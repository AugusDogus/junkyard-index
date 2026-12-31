import {
  Body,
  Button,
  Column,
  Container,
  Head,
  Heading,
  Hr,
  Html,
  Img,
  Link,
  Preview,
  Row,
  Section,
  Text,
} from "@react-email/components";

const font = "-apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif";

const responsiveAndDarkCss = [
  "@media only screen and (max-width:480px){",
  ".ji-body>table>tbody>tr>td{padding:16px 8px!important}",
  ".ji-card{padding:24px 18px!important}",
  ".ji-fact-label{width:38%!important;font-size:13px!important}",
  ".ji-fact-value{font-size:13px!important}",
  "}",
  "@media (prefers-color-scheme:dark){",
  "body,.ji-body,.ji-body>table>tbody>tr>td{background-color:#0a0a0a!important}",
  ".ji-card{background-color:#141414!important;border-color:#262626!important}",
  ".ji-surface{background-color:#1c1c1c!important;border-color:#2e2e2e!important}",
  ".ji-box,.ji-card-item{background-color:#181818!important;border-color:#2e2e2e!important}",
  ".ji-placeholder{background-color:#262626!important;border-color:#363636!important;color:#a3a3a3!important}",
  ".ji-divider{border-bottom-color:#2e2e2e!important}",
  ".ji-heading{color:#fafafa!important}",
  ".ji-text{color:#d4d4d4!important}",
  ".ji-muted,.ji-footer{color:#a3a3a3!important}",
  ".ji-link{color:#f5f5f5!important}",
  ".ji-link-subtle{color:#a3a3a3!important}",
  ".ji-code{background-color:#262626!important;color:#fafafa!important}",
  ".ji-btn{background-color:#fafafa!important;color:#0a0a0a!important}",
  ".ji-callout-warn{background-color:#2b1709!important;border-color:#7c2d12!important}",
  ".ji-callout-warn-text{color:#fed7aa!important}",
  ".ji-hr{border-color:#2e2e2e!important;border-top-color:#2e2e2e!important}",
  "}",
].join("");

export const SENTINEL = {
  preview: "__JI_PREVIEW__",
  heading: "__JI_HEADING__",
  body: "__JI_BODY__",
  footer: "__JI_FOOTER__",
  content: "__JI_CONTENT__",
  label: "__JI_LABEL__",
  value: "__JI_VALUE__",
  href: "https://ji-sentinel.invalid/href",
  src: "https://ji-sentinel.invalid/src",
  alt: "__JI_ALT__",
  title: "__JI_TITLE__",
  subtitle: "__JI_SUBTITLE__",
  media: "__JI_MEDIA__",
  details: "__JI_DETAILS__",
} as const;

export function EmailShellPrimitive() {
  return (
    <Html lang="en">
      <Head>
        <meta name="color-scheme" content="light dark" />
        <meta name="supported-color-schemes" content="light dark" />
        <style>{responsiveAndDarkCss}</style>
      </Head>
      <Preview>{SENTINEL.preview}</Preview>
      <Body
        className="ji-body"
        style={{ backgroundColor: "#f5f5f5", fontFamily: font, margin: 0, padding: "32px 12px" }}
      >
        <Container
          className="ji-card"
          style={{
            backgroundColor: "#ffffff",
            border: "1px solid #ebebeb",
            borderRadius: "12px",
            maxWidth: "520px",
            padding: "32px 28px",
          }}
        >
          <Row style={{ marginBottom: "28px" }}>
            <Column style={{ width: "38px" }}>
              <Img
                src="https://junkyardindex.com/icon.png"
                width="28"
                height="28"
                alt=""
                style={{ borderRadius: "6px" }}
              />
            </Column>
            <Column>
              <Link
                href="https://junkyardindex.com"
                className="ji-heading"
                style={{
                  fontSize: "16px",
                  fontWeight: 600,
                  color: "#0a0a0a",
                  textDecoration: "none",
                }}
              >
                Junkyard Index
              </Link>
            </Column>
          </Row>
          <Heading
            as="h1"
            className="ji-heading"
            style={{
              fontSize: "24px",
              lineHeight: "32px",
              fontWeight: 700,
              color: "#0a0a0a",
              margin: "0 0 16px",
              letterSpacing: "-0.02em",
              wordBreak: "break-word",
            }}
          >
            {SENTINEL.heading}
          </Heading>
          {SENTINEL.body}
          <Hr className="ji-hr" style={{ borderColor: "#ebebeb", margin: "28px 0 16px" }} />
          {SENTINEL.footer}
        </Container>
      </Body>
    </Html>
  );
}

export function ParagraphPrimitive() {
  return (
    <Text
      className="ji-text"
      style={{
        fontSize: "16px",
        lineHeight: "26px",
        color: "#262626",
        margin: "0 0 16px",
        wordBreak: "break-word",
      }}
    >
      {SENTINEL.content}
    </Text>
  );
}

export function MutedTextPrimitive({
  align = "left",
  italic = false,
}: {
  readonly align?: "left" | "center";
  readonly italic?: boolean;
}) {
  return (
    <Text
      className="ji-muted"
      style={{
        fontSize: "13px",
        lineHeight: "20px",
        color: "#666666",
        margin: align === "center" ? "8px 0 16px" : "0 0 14px",
        textAlign: align,
        fontStyle: italic ? "italic" : "normal",
        wordBreak: "break-word",
      }}
    >
      {SENTINEL.content}
    </Text>
  );
}

export function FooterTextPrimitive({
  breakAll = false,
  spaced = false,
}: {
  readonly breakAll?: boolean;
  readonly spaced?: boolean;
}) {
  return (
    <Text
      className="ji-footer"
      style={{
        fontSize: "12px",
        lineHeight: "18px",
        color: "#737373",
        margin: spaced ? "8px 0 0" : "0",
        wordBreak: breakAll ? "break-all" : "break-word",
      }}
    >
      {SENTINEL.content}
    </Text>
  );
}

export function FactsBoxPrimitive() {
  return (
    <Section
      className="ji-box"
      style={{
        border: "1px solid #ebebeb",
        borderRadius: "8px",
        padding: "2px 16px",
        margin: "0 0 20px",
      }}
    >
      {SENTINEL.content}
    </Section>
  );
}

export function FactRowPrimitive({ last = false }: { readonly last?: boolean }) {
  return (
    <Row
      className={last ? undefined : "ji-divider"}
      style={last ? undefined : { borderBottom: "1px solid #ebebeb" }}
    >
      <Column
        className="ji-muted ji-fact-label"
        style={{
          padding: "11px 10px 11px 0",
          fontSize: "14px",
          lineHeight: "20px",
          color: "#666666",
          width: "38%",
          verticalAlign: "top",
        }}
      >
        {SENTINEL.label}
      </Column>
      <Column
        className="ji-heading ji-fact-value"
        style={{
          padding: "11px 0",
          fontSize: "14px",
          lineHeight: "20px",
          color: "#0a0a0a",
          fontWeight: 600,
          textAlign: "right",
          verticalAlign: "top",
          wordBreak: "break-word",
        }}
      >
        {SENTINEL.value}
      </Column>
    </Row>
  );
}

export function WarningCalloutPrimitive() {
  return (
    <Section
      className="ji-callout-warn"
      style={{
        backgroundColor: "#fff7ed",
        border: "1px solid #fed7aa",
        borderRadius: "8px",
        padding: "14px 16px",
        margin: "0 0 20px",
      }}
    >
      <Text
        className="ji-callout-warn-text"
        style={{
          fontSize: "15px",
          lineHeight: "23px",
          color: "#7c2d12",
          margin: 0,
          wordBreak: "break-word",
        }}
      >
        {SENTINEL.content}
      </Text>
    </Section>
  );
}

export function NeutralCalloutPrimitive() {
  return (
    <Section
      className="ji-surface"
      style={{
        backgroundColor: "#fafafa",
        border: "1px solid #ebebeb",
        borderRadius: "8px",
        padding: "14px 16px",
        margin: "0 0 20px",
      }}
    >
      <Text
        className="ji-muted"
        style={{
          fontSize: "12px",
          lineHeight: "16px",
          fontWeight: 600,
          color: "#666666",
          margin: "0 0 6px",
          textTransform: "uppercase",
          letterSpacing: "0.04em",
        }}
      >
        {SENTINEL.label}
      </Text>
      <Text
        className="ji-text"
        style={{
          fontSize: "15px",
          lineHeight: "23px",
          color: "#262626",
          margin: 0,
          whiteSpace: "pre-wrap",
          wordBreak: "break-word",
        }}
      >
        {SENTINEL.content}
      </Text>
    </Section>
  );
}

export function PrimaryButtonPrimitive() {
  return (
    <Row style={{ margin: "20px 0 16px" }}>
      <Column align="center" style={{ textAlign: "center" }}>
        <table
          align="center"
          border={0}
          cellPadding={0}
          cellSpacing={0}
          role="presentation"
          style={{ margin: "0 auto" }}
        >
          <tbody>
            <tr>
              <td align="center" style={{ textAlign: "center" }}>
                <Button
                  href={SENTINEL.href}
                  className="ji-btn"
                  style={{
                    backgroundColor: "#0a0a0a",
                    color: "#ffffff",
                    fontSize: "15px",
                    fontWeight: 600,
                    lineHeight: "20px",
                    borderRadius: "8px",
                    padding: "12px 22px",
                    textDecoration: "none",
                    display: "inline-block",
                  }}
                >
                  {SENTINEL.label}
                </Button>
              </td>
            </tr>
          </tbody>
        </table>
      </Column>
    </Row>
  );
}

export function SearchHeaderPrimitive() {
  return (
    <Section
      className="ji-surface"
      style={{
        backgroundColor: "#fafafa",
        border: "1px solid #ebebeb",
        borderRadius: "8px",
        padding: "12px 16px",
        margin: "22px 0 12px",
      }}
    >
      <Heading
        as="h2"
        className="ji-heading"
        style={{
          fontSize: "16px",
          lineHeight: "22px",
          fontWeight: 600,
          color: "#0a0a0a",
          margin: 0,
          wordBreak: "break-word",
        }}
      >
        {SENTINEL.title}
      </Heading>
      <Text
        className="ji-muted"
        style={{
          fontSize: "13px",
          lineHeight: "19px",
          color: "#666666",
          margin: "3px 0 0",
          wordBreak: "break-word",
        }}
      >
        {SENTINEL.subtitle}
      </Text>
    </Section>
  );
}

export function VehicleCardPrimitive() {
  return (
    <Section
      className="ji-card-item"
      style={{
        border: "1px solid #ebebeb",
        borderRadius: "8px",
        backgroundColor: "#ffffff",
        padding: "12px",
        margin: "0 0 10px",
      }}
    >
      <Row>
        <Column style={{ width: "92px", verticalAlign: "top" }}>{SENTINEL.media}</Column>
        <Column style={{ paddingLeft: "12px", verticalAlign: "top" }}>{SENTINEL.details}</Column>
      </Row>
    </Section>
  );
}

export function VehiclePhotoPrimitive() {
  return (
    <Img
      src={SENTINEL.src}
      width="84"
      height="63"
      alt={SENTINEL.alt}
      style={{
        borderRadius: "6px",
        display: "block",
        objectFit: "cover",
        backgroundColor: "#f0f0f0",
      }}
    />
  );
}

export function VehiclePhotoFallbackPrimitive() {
  return (
    <Section
      align="left"
      width="84"
      className="ji-placeholder"
      style={{
        width: "84px",
        height: "63px",
        borderRadius: "6px",
        backgroundColor: "#f5f5f5",
        border: "1px solid #ebebeb",
        textAlign: "center",
        margin: 0,
      }}
    >
      <Text
        className="ji-muted"
        style={{
          fontSize: "11px",
          lineHeight: "61px",
          color: "#737373",
          margin: 0,
        }}
      >
        No image
      </Text>
    </Section>
  );
}

export function VehicleTitlePrimitive() {
  return (
    <Text
      className="ji-heading"
      style={{
        fontSize: "15px",
        lineHeight: "20px",
        fontWeight: 600,
        color: "#0a0a0a",
        margin: "0 0 3px",
        wordBreak: "break-word",
      }}
    >
      {SENTINEL.content}
    </Text>
  );
}

export function VehicleYardPrimitive() {
  return (
    <Text
      className="ji-text"
      style={{
        fontSize: "13px",
        lineHeight: "19px",
        fontWeight: 500,
        color: "#262626",
        margin: "0",
        wordBreak: "break-word",
      }}
    >
      {SENTINEL.content}
    </Text>
  );
}

export function VehicleMetaPrimitive({ spaced = false }: { readonly spaced?: boolean }) {
  return (
    <Text
      className="ji-muted"
      style={{
        fontSize: "12px",
        lineHeight: "18px",
        color: "#666666",
        margin: spaced ? "4px 0 0" : "1px 0 0",
        wordBreak: "break-word",
      }}
    >
      {SENTINEL.content}
    </Text>
  );
}

export function VehicleCodeLinePrimitive() {
  return (
    <Text
      className="ji-text"
      style={{
        fontSize: "12px",
        lineHeight: "18px",
        color: "#262626",
        margin: "4px 0 0",
        wordBreak: "break-all",
      }}
    >
      {SENTINEL.label}
      <code
        className="ji-code"
        style={{
          fontFamily: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
          fontSize: "11px",
          backgroundColor: "#f5f5f5",
          color: "#0a0a0a",
          padding: "1px 5px",
          borderRadius: "4px",
        }}
      >
        {SENTINEL.value}
      </code>
    </Text>
  );
}

export function VehicleActionLinkPrimitive() {
  return (
    <Text style={{ fontSize: "13px", lineHeight: "19px", margin: "6px 0 0" }}>
      <Link
        href={SENTINEL.href}
        className="ji-link"
        style={{ color: "#0a0a0a", textDecoration: "underline", fontWeight: 500 }}
      >
        {SENTINEL.label}
      </Link>
    </Text>
  );
}

export function InlineLinkPrimitive({ subtle = false }: { readonly subtle?: boolean }) {
  return (
    <Link
      href={SENTINEL.href}
      className={subtle ? "ji-link-subtle" : "ji-link"}
      style={{
        color: subtle ? "#737373" : "#0a0a0a",
        textDecoration: "underline",
        fontWeight: subtle ? 400 : 500,
      }}
    >
      {SENTINEL.label}
    </Link>
  );
}

export function InlineStrongPrimitive() {
  return (
    <strong className="ji-heading" style={{ fontWeight: 600, color: "#0a0a0a" }}>
      {SENTINEL.content}
    </strong>
  );
}
