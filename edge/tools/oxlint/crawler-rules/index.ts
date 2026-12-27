import { defineRule, eslintCompatPlugin, type ESTree } from "@oxlint/plugins";

const CRAWLER_SOURCE_OR_PLATFORM_PATH = /(^|\/)packages\/crawlers\/src\/(sources|platforms)\//u;
const TEST_FILE_PATH = /\.test\.ts$/u;

const FORBIDDEN_PLUMBING_IDENTIFIERS = new Set([
  "fetch",
  "AbortSignal",
  "AbortController",
  "setTimeout",
  "setInterval",
  "gzipSync",
  "gunzipSync",
  "deflateSync",
  "inflateSync",
  "CompressionStream",
  "DecompressionStream",
  "createHash",
  "encodeCursor",
  "decodeCursor",
  "cursorSpillKey",
  "EngineCursorEnvelope",
]);

const FORBIDDEN_HEADER_LITERAL = /^(user-agent|retry-after)$/iu;
const FORBIDDEN_CURSOR_LITERAL = /^(gzip-base64-v1|r2-spill-v1|cursorSpillKey)$/u;

const FORBIDDEN_PLUMBING_CONST_NAME =
  /(TIMEOUT(_MS)?|MAX_.*BYTES|MAX_CURSOR|CURSOR_.*CAP|RETRY_LIMIT|MAX_RETRIES|BACKOFF|LIFETIME_MS|USER_AGENT)/u;

const EQUALITY_OPERATORS = new Set(["==", "===", "!=", "!=="]);
const MIN_OVERRIDE_REASON_LENGTH = 8;

function isScopedCrawlerFile(filename: string): boolean {
  const normalized = filename.replaceAll("\\", "/");

  return CRAWLER_SOURCE_OR_PLATFORM_PATH.test(normalized) && !TEST_FILE_PATH.test(normalized);
}

function propertyKeyName(property: ESTree.Property): string | null {
  if (property.computed) return null;

  if (property.key.type === "Identifier") return property.key.name;

  if (property.key.type === "Literal" && isStringLiteralNode(property.key)) {
    return property.key.value;
  }

  return null;
}

function isStringLiteralNode(
  node: ESTree.Node,
): node is ESTree.Literal & { readonly value: string } {
  return node.type === "Literal" && node.raw !== undefined && /^["']/u.test(node.raw);
}

function isNumberLiteral429(node: ESTree.Node): boolean {
  return node.type === "Literal" && node.value === 429;
}

function isMemberPropertyAccess(node: ESTree.Identifier): boolean {
  const parent = node.parent;

  if (parent === null || parent === undefined) return false;

  if (parent.type === "MemberExpression" && parent.property === node && !parent.computed) {
    return true;
  }

  if (parent.type === "Property" && parent.key === node && !parent.computed && !parent.shorthand) {
    return true;
  }

  return false;
}

/**
 * Forbids per-source timeouts, byte caps, retries, user agents, hashes,
 * gzip compression, cursor serialization, HTTP 429 handling, and raw `fetch`
 * inside `packages/crawlers/src/sources/` and `packages/crawlers/src/platforms/`.
 */
export const noCrawlerPlumbingRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Forbid per-source or per-platform HTTP transport, retry, timeout, byte cap, User-Agent, hashing, compression, and cursor serialization plumbing.",
    },
    messages: {
      forbiddenIdentifier:
        'Crawler sources and platforms may not use "{{name}}"; the unified crawler engine owns transport, timeouts, retries, hashing, compression, and cursors.',
      forbiddenHeader:
        'Crawler sources and platforms may not set or parse "{{header}}"; the unified crawler engine owns User-Agent and Retry-After handling.',
      forbiddenStatus429:
        "Crawler sources and platforms may not handle HTTP 429 directly; the unified crawler engine owns rate-limit backoff and chunk deferral.",
      forbiddenConstant:
        'Crawler sources and platforms may not declare per-source plumbing constant "{{name}}"; declare documented overrides via `site.limits` instead.',
      forbiddenCursorLiteral:
        'Crawler sources and platforms may not reference raw cursor wire token "{{token}}"; progress packing is owned by the unified crawler engine.',
    },
  },
  createOnce(context) {
    return {
      Identifier(node) {
        if (!isScopedCrawlerFile(context.filename)) return;

        if (isMemberPropertyAccess(node)) return;

        if (FORBIDDEN_PLUMBING_IDENTIFIERS.has(node.name)) {
          context.report({
            node,
            messageId: "forbiddenIdentifier",
            data: { name: node.name },
          });
        }
      },

      VariableDeclarator(node) {
        if (!isScopedCrawlerFile(context.filename)) return;

        if (node.id.type !== "Identifier") return;

        if (FORBIDDEN_PLUMBING_CONST_NAME.test(node.id.name)) {
          context.report({
            node: node.id,
            messageId: "forbiddenConstant",
            data: { name: node.id.name },
          });
        }
      },

      Literal(node) {
        if (!isScopedCrawlerFile(context.filename)) return;

        if (!isStringLiteralNode(node)) return;

        if (FORBIDDEN_HEADER_LITERAL.test(node.value)) {
          context.report({
            node,
            messageId: "forbiddenHeader",
            data: { header: node.value },
          });

          return;
        }

        if (FORBIDDEN_CURSOR_LITERAL.test(node.value)) {
          context.report({
            node,
            messageId: "forbiddenCursorLiteral",
            data: { token: node.value },
          });
        }
      },

      BinaryExpression(node) {
        if (!isScopedCrawlerFile(context.filename)) return;

        if (!EQUALITY_OPERATORS.has(node.operator)) return;

        if (isNumberLiteral429(node.left) || isNumberLiteral429(node.right)) {
          context.report({
            node,
            messageId: "forbiddenStatus429",
          });
        }
      },
    };
  },
});

/**
 * Verifies that every entry inside `limits: { ... }` in a crawler source or
 * platform file is a DocumentedOverride with a non-empty written `reason`
 * string literal (either `{ value, reason: "..." }` or `documentedOverride(v, "...")`).
 */
export const requireDocumentedLimitOverrideRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Require every entry in `site.limits` to provide a written `reason` string explaining why the engine default is overridden.",
    },
    messages: {
      undocumentedOverride:
        'Limit override "{{field}}" must be a documented override with a non-empty written `reason` (at least 8 characters), e.g. `{ value: ..., reason: "..." }` or `documentedOverride(..., "...")`.',
    },
  },
  createOnce(context) {
    const checkOverrideValue = (field: string, valueNode: ESTree.Expression) => {
      if (valueNode.type === "CallExpression") {
        const callee = valueNode.callee;
        const isHelper = callee.type === "Identifier" && callee.name === "documentedOverride";
        const reasonArg = valueNode.arguments[1];

        if (
          isHelper &&
          reasonArg !== undefined &&
          isStringLiteralNode(reasonArg) &&
          reasonArg.value.trim().length >= MIN_OVERRIDE_REASON_LENGTH
        ) {
          return;
        }

        context.report({
          node: valueNode,
          messageId: "undocumentedOverride",
          data: { field },
        });

        return;
      }

      if (valueNode.type !== "ObjectExpression") {
        context.report({
          node: valueNode,
          messageId: "undocumentedOverride",
          data: { field },
        });

        return;
      }

      let hasValue = false;
      let hasValidReason = false;

      for (const prop of valueNode.properties) {
        if (prop.type !== "Property") continue;
        const key = propertyKeyName(prop);

        if (key === "value") {
          hasValue = true;
        }

        if (
          key === "reason" &&
          isStringLiteralNode(prop.value) &&
          prop.value.value.trim().length >= MIN_OVERRIDE_REASON_LENGTH
        ) {
          hasValidReason = true;
        }
      }

      if (!hasValue || !hasValidReason) {
        context.report({
          node: valueNode,
          messageId: "undocumentedOverride",
          data: { field },
        });
      }
    };

    return {
      Property(node) {
        if (!isScopedCrawlerFile(context.filename)) return;

        if (propertyKeyName(node) !== "limits") return;

        if (node.value.type !== "ObjectExpression") return;

        for (const limitProp of node.value.properties) {
          if (limitProp.type !== "Property") continue;
          const field = propertyKeyName(limitProp) ?? "<computed>";
          checkOverrideValue(field, limitProp.value);
        }
      },
    };
  },
});

const crawlerRulesPlugin = eslintCompatPlugin({
  meta: { name: "crawler-rules" },
  rules: {
    "no-crawler-plumbing": noCrawlerPlumbingRule,
    "require-documented-limit-override": requireDocumentedLimitOverrideRule,
  },
});

export default crawlerRulesPlugin;
