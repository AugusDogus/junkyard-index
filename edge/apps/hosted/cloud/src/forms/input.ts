import { Schema, SchemaIssue } from "effect";

// The same email grammar used by the legacy Zod contact and yard schemas.
const emailPattern =
  /^(?!\.)(?!.*\.\.)([A-Za-z0-9_'+\-.]*)[A-Za-z0-9_+-]@([A-Za-z0-9][A-Za-z0-9-]*\.)+[A-Za-z]{2,}$/u;

export const email = Schema.isPattern(emailPattern, { message: "Invalid email address" });

export const Contact = Schema.Struct({
  name: Schema.String.check(
    Schema.isMinLength(1, { message: "Name is required" }),
    Schema.isMaxLength(100, { message: "Name must be at most 100 characters" }),
  ),
  email: Schema.String.check(email),
  message: Schema.String.check(
    Schema.isMinLength(10, { message: "Message must be at least 10 characters" }),
    Schema.isMaxLength(5000, { message: "Message must be at most 5000 characters" }),
  ),
});

function websiteUrl(value: string) {
  const url = URL.parse(/^https?:\/\//iu.test(value) ? value : "https://" + value);

  if (!url || !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/iu.test(url.hostname)) return null;
  url.username = "";
  url.password = "";

  return url.href;
}

export const YardRequest = Schema.Struct({
  yardName: Schema.Trim.check(
    Schema.isMinLength(2, { message: "Yard name must be at least 2 characters" }),
    Schema.isMaxLength(200, { message: "Yard name must be at most 200 characters" }),
  ),
  website: Schema.optional(
    Schema.Trim.check(
      Schema.isMaxLength(500),
      Schema.makeFilter((value) => websiteUrl(value) !== null, {
        message: "Website must be a valid URL",
      }),
    ),
  ),
  requesterEmail: Schema.optional(Schema.Trim.check(email, Schema.isMaxLength(320))),
  clientDistinctId: Schema.optional(
    Schema.Trim.check(Schema.isMinLength(8), Schema.isMaxLength(255)),
  ),
});

export const normalizedWebsite = (request: typeof YardRequest.Type) =>
  request.website ? websiteUrl(request.website) : null;

export const fieldMessage = (error: Schema.SchemaError) =>
  SchemaIssue.makeFormatterStandardSchemaV1()(error.issue).issues[0]?.message ?? "Invalid input";
