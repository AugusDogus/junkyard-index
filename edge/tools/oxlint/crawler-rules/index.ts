import { defineRule, eslintCompatPlugin, type ESTree } from "@oxlint/plugins";

const SOURCE_FILE_PATH = /(^|\/)packages\/crawlers\/src\/sources\//u;
const PLATFORM_FILE_PATH = /(^|\/)packages\/crawlers\/src\/platforms\//u;
const TEST_FILE_PATH = /\.test(?:-support)?\.ts$/u;

const SOURCE_IMPORT_ALLOWLIST = /^\.\.\/(engine\/public\.ts|platforms\/)/u;

const PLATFORM_IMPORT_BLOCKLIST =
  /^(node:)?(crypto|zlib|http|https|net|child_process|fs)$|playwright-core|undici|@hyperbrowser|^\.\.\/engine\/(?!public\.ts$)/u;

const BANNED_GLOBALS = new Set([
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
  "XMLHttpRequest",
  "WebSocket",
  "eval",
  "Function",
  "require",
]);

const BANNED_MEMBER_ROOTS = new Set(["globalThis", "window", "self", "Bun", "crypto"]);

const BANNED_MEMBER_PROPS = new Set([
  "fetch",
  "setTimeout",
  "setInterval",
  "AbortController",
  "AbortSignal",
  "CompressionStream",
  "DecompressionStream",
  "subtle",
  "createHash",
  "XMLHttpRequest",
  "WebSocket",
  "eval",
]);

const FORBIDDEN_HEADER_LITERAL = /^(user-agent|retry-after)$/iu;
const FORBIDDEN_CURSOR_LITERAL = /^(gzip-base64-v1|r2-spill-v1|cursorSpillKey)$/u;

const FORBIDDEN_PLUMBING_CONST_NAME =
  /(TIMEOUT(_MS)?|MAX_.*BYTES|MAX_CURSOR|CURSOR_.*CAP|RETRY_LIMIT|MAX_RETRIES|BACKOFF|LIFETIME_MS|USER_AGENT)/u;

const SUPPRESSION_COMMENT_RE = /\b(oxlint-disable|eslint-disable|@ts-ignore|@ts-expect-error)\b/iu;
const EQUALITY_OPERATORS = new Set(["==", "===", "!=", "!=="]);
const RATE_LIMIT_STATUS_CODES = new Set([429]);
const MIN_OVERRIDE_REASON_LENGTH = 8;

function classifyFile(filename: string): "source" | "platform" | null {
  const normalized = filename.replaceAll("\\", "/");

  if (TEST_FILE_PATH.test(normalized)) return null;

  if (SOURCE_FILE_PATH.test(normalized)) return "source";

  if (PLATFORM_FILE_PATH.test(normalized)) return "platform";

  return null;
}

function isStringLiteralNode(
  node: ESTree.Node,
): node is ESTree.Literal & { readonly value: string } {
  return node.type === "Literal" && node.raw !== undefined && /^["']/u.test(node.raw);
}

function propertyKeyName(property: ESTree.Property): string | null {
  if (property.computed) return null;

  if (property.key.type === "Identifier") return property.key.name;

  if (property.key.type === "Literal" && isStringLiteralNode(property.key)) {
    return property.key.value;
  }

  return null;
}

function isNonComputedPropertyName(node: ESTree.Identifier): boolean {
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

function isRateLimitNumber(node: ESTree.Node): boolean {
  return (
    node.type === "Literal" &&
    Number.isInteger(node.value) &&
    RATE_LIMIT_STATUS_CODES.has(Number(node.value))
  );
}

/**
 * Hardened crawler source/platform fence rule:
 * - Enforces source import allowlist & platform transport import blocklist (static + dynamic import/require)
 * - Blocks banned globals directly, via globalThis/window/self/Bun/crypto member access (dot & bracket), and via destructuring
 * - Blocks HTTP 429 handling (comparisons, switch cases, array `.includes`)
 * - Blocks per-source plumbing constants, User-Agent/Retry-After strings, cursor tokens
 * - Forbids oxlint-disable / eslint-disable / @ts-ignore / @ts-expect-error comments
 */
export const noCrawlerPlumbingRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Enforce strict import allowlist, banned globals, status-code retry fences, and no lint-disable bypasses in crawler sources and platforms.",
    },
    messages: {
      forbiddenIdentifier:
        'Crawler sources and platforms may not use "{{name}}"; the unified engine owns transport, timers, hashing, compression, and cursors.',
      forbiddenMemberAccess:
        'Crawler sources and platforms may not access "{{expr}}"; the unified engine owns transport, timers, and crypto.',
      forbiddenImport:
        'Import "{{source}}" is forbidden here; crawler sources may only import "../engine/public.ts" or "../platforms/...".',
      forbiddenDynamicImport:
        "Dynamic import() is forbidden in crawler sources and platforms; use static allowlisted imports only.",
      forbiddenHeader:
        'Crawler sources and platforms may not set or parse "{{header}}"; the unified engine owns User-Agent and Retry-After.',
      forbiddenStatus429:
        "Crawler sources and platforms may not branch on HTTP 429; the unified engine owns rate-limit backoff and chunk deferral.",
      forbiddenConstant:
        'Crawler sources and platforms may not declare per-source plumbing constant "{{name}}"; use documented `site.limits` overrides.',
      forbiddenCursorLiteral:
        'Crawler sources and platforms may not reference raw cursor wire token "{{token}}".',
      forbiddenSuppression:
        "Lint/type suppression comments (oxlint-disable, eslint-disable, @ts-ignore, @ts-expect-error) are forbidden in crawler sources and platforms.",
    },
  },
  createOnce(context) {
    const checkSpecifier = (node: ESTree.Node, specifier: string, kind: "source" | "platform") => {
      if (kind === "source" && !SOURCE_IMPORT_ALLOWLIST.test(specifier)) {
        context.report({ node, messageId: "forbiddenImport", data: { source: specifier } });
      } else if (kind === "platform" && PLATFORM_IMPORT_BLOCKLIST.test(specifier)) {
        context.report({ node, messageId: "forbiddenImport", data: { source: specifier } });
      }
    };

    return {
      Program() {
        const kind = classifyFile(context.filename);

        if (kind === null) return;

        for (const comment of context.sourceCode.getAllComments()) {
          if (SUPPRESSION_COMMENT_RE.test(comment.value)) {
            context.report({
              loc: comment.loc,
              messageId: "forbiddenSuppression",
            });
          }
        }
      },

      ImportDeclaration(node) {
        const kind = classifyFile(context.filename);

        if (kind === null || !isStringLiteralNode(node.source)) return;
        checkSpecifier(node.source, node.source.value, kind);
      },

      ExportNamedDeclaration(node) {
        const kind = classifyFile(context.filename);

        if (kind === null || node.source === null || !isStringLiteralNode(node.source)) return;
        checkSpecifier(node.source, node.source.value, kind);
      },

      ExportAllDeclaration(node) {
        const kind = classifyFile(context.filename);

        if (kind === null || !isStringLiteralNode(node.source)) return;
        checkSpecifier(node.source, node.source.value, kind);
      },

      ImportExpression(node) {
        if (classifyFile(context.filename) === null) return;
        context.report({ node, messageId: "forbiddenDynamicImport" });
      },

      MemberExpression(node) {
        if (classifyFile(context.filename) === null) return;

        if (node.object.type !== "Identifier" || !BANNED_MEMBER_ROOTS.has(node.object.name)) {
          return;
        }

        const propName =
          !node.computed && node.property.type === "Identifier"
            ? node.property.name
            : node.computed && isStringLiteralNode(node.property)
              ? node.property.value
              : null;

        if (propName !== null && BANNED_MEMBER_PROPS.has(propName)) {
          context.report({
            node,
            messageId: "forbiddenMemberAccess",
            data: { expr: `${node.object.name}.${propName}` },
          });
        }
      },

      VariableDeclarator(node) {
        if (classifyFile(context.filename) === null) return;

        if (node.id.type === "Identifier" && FORBIDDEN_PLUMBING_CONST_NAME.test(node.id.name)) {
          context.report({
            node: node.id,
            messageId: "forbiddenConstant",
            data: { name: node.id.name },
          });
        }

        // Catch destructuring banned globals: `const { fetch } = globalThis`, `const { subtle } = crypto`
        if (
          node.id.type === "ObjectPattern" &&
          node.init !== null &&
          node.init.type === "Identifier" &&
          BANNED_MEMBER_ROOTS.has(node.init.name)
        ) {
          for (const prop of node.id.properties) {
            if (prop.type !== "Property") continue;
            const key = propertyKeyName(prop);

            if (key !== null && BANNED_MEMBER_PROPS.has(key)) {
              context.report({
                node: prop,
                messageId: "forbiddenMemberAccess",
                data: { expr: `${node.init.name}.${key}` },
              });
            }
          }
        }
      },

      Identifier(node) {
        if (classifyFile(context.filename) === null) return;

        if (isNonComputedPropertyName(node)) return;

        if (BANNED_GLOBALS.has(node.name)) {
          context.report({
            node,
            messageId: "forbiddenIdentifier",
            data: { name: node.name },
          });
        }
      },

      Literal(node) {
        if (classifyFile(context.filename) === null || !isStringLiteralNode(node)) return;

        if (FORBIDDEN_HEADER_LITERAL.test(node.value)) {
          context.report({ node, messageId: "forbiddenHeader", data: { header: node.value } });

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
        if (classifyFile(context.filename) === null) return;

        if (!EQUALITY_OPERATORS.has(node.operator)) return;

        if (isRateLimitNumber(node.left) || isRateLimitNumber(node.right)) {
          context.report({ node, messageId: "forbiddenStatus429" });
        }
      },

      SwitchCase(node) {
        if (classifyFile(context.filename) === null) return;

        if (node.test !== null && isRateLimitNumber(node.test)) {
          context.report({ node, messageId: "forbiddenStatus429" });
        }
      },

      ArrayExpression(node) {
        if (classifyFile(context.filename) === null) return;

        if (node.elements.some((el) => el !== null && isRateLimitNumber(el))) {
          context.report({ node, messageId: "forbiddenStatus429" });
        }
      },
    };
  },
});

/**
 * Requires `limits` to be an inline object literal (no variable indirection,
 * no spread, no computed keys) where every entry is `{ value, reason: "..." }`
 * or `documentedOverride(v, "...")` with a string literal reason >= 8 chars.
 */
export const requireDocumentedLimitOverrideRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Require `site.limits` to be an inline object literal with a written `reason` on every override.",
    },
    messages: {
      limitsIndirection:
        "`limits` must be an inline object literal without variable indirection, spreads, or computed keys.",
      undocumentedOverride:
        'Limit override "{{field}}" must be a documented override with a string literal `reason` (>= 8 chars).',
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

        context.report({ node: valueNode, messageId: "undocumentedOverride", data: { field } });

        return;
      }

      if (valueNode.type !== "ObjectExpression") {
        context.report({ node: valueNode, messageId: "undocumentedOverride", data: { field } });

        return;
      }

      let hasValue = false;
      let hasValidReason = false;

      for (const prop of valueNode.properties) {
        if (prop.type !== "Property") continue;
        const key = propertyKeyName(prop);

        if (key === "value") hasValue = true;

        if (
          key === "reason" &&
          isStringLiteralNode(prop.value) &&
          prop.value.value.trim().length >= MIN_OVERRIDE_REASON_LENGTH
        ) {
          hasValidReason = true;
        }
      }

      if (!hasValue || !hasValidReason) {
        context.report({ node: valueNode, messageId: "undocumentedOverride", data: { field } });
      }
    };

    return {
      Property(node) {
        if (classifyFile(context.filename) === null) return;

        if (propertyKeyName(node) !== "limits") return;

        if (node.value.type !== "ObjectExpression") {
          context.report({ node: node.value, messageId: "limitsIndirection" });

          return;
        }

        for (const limitProp of node.value.properties) {
          if (limitProp.type !== "Property") {
            context.report({ node: limitProp, messageId: "limitsIndirection" });
            continue;
          }

          if (limitProp.computed) {
            context.report({ node: limitProp, messageId: "limitsIndirection" });
            continue;
          }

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
