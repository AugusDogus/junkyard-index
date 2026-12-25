import { Buffer } from "node:buffer";
import { createHash, randomBytes } from "node:crypto";
import type {
  CreateYardInviteInput,
  CreateYardInviteResponse,
  CreateYardProfileInput,
  RevokeYardInviteInput,
  RevokeYardMemberInput,
  UploadedPhotoResponse,
  YardOsInvitePreviewResponse,
  YardOsInviteSummary,
  YardOsLiveVehicle,
  YardOsMemberSummary,
  YardOsPhotoRef,
  YardOsRole,
  YardOsWorkspaceResponse,
  YardOsYardProfileSummary,
} from "@junkyard-index/hosted-cloud-web/yard-os";
import { Region } from "@junkyard-index/inventory/region";
import { RuntimeContext } from "alchemy";
import { Clock, Effect, Option, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { photoPrefix, photoSize } from "../photos/donor-photo.ts";
import type { DonorPhotoWriter } from "../photos/donor-photo-write.ts";
import { readLocalBuyerDemand } from "./demand.ts";

export interface YardOsOperator {
  readonly userId: string;
  readonly email: string;
  readonly name: string;
  readonly isAdmin: boolean;
}

export class YardOsAccessError extends Schema.TaggedError<YardOsAccessError>()(
  "YardOsAccessError",
  {
    status: Schema.Literals([400, 401, 403, 404, 409, 503]),
    message: Schema.String,
  },
) {}

const LotConfigSchema = Schema.Struct({
  sections: Schema.optionalKey(Schema.Array(Schema.String)),
});

const YardWithRoleRow = Schema.Struct({
  id: Schema.String,
  slug: Schema.String,
  name: Schema.String,
  service_type: Schema.Literals(["self_service", "full_service", "both"]),
  address: Schema.NullOr(Schema.String),
  city: Schema.String,
  state: Schema.String,
  postal_code: Schema.NullOr(Schema.String),
  lat: Schema.NullOr(Schema.Number),
  lng: Schema.NullOr(Schema.Number),
  phone: Schema.NullOr(Schema.String),
  website_url: Schema.NullOr(Schema.String),
  source: Schema.NullOr(Schema.String),
  location_code: Schema.NullOr(Schema.String),
  lot_config: Schema.Unknown,
  status: Schema.Literals(["draft", "preview", "active", "paused"]),
  role: Schema.Literals(["owner", "manager", "intake"]),
});

const VehicleListRow = Schema.Struct({
  id: Schema.String,
  yard_id: Schema.String,
  vin: Schema.String,
  status: Schema.Literals(["on_lot", "crushed", "removed"]),
  year: Schema.Int,
  make: Schema.String,
  model: Schema.String,
  trim: Schema.NullOr(Schema.String),
  engine: Schema.NullOr(Schema.String),
  transmission: Schema.NullOr(Schema.String),
  drive_type: Schema.NullOr(Schema.String),
  body_class: Schema.NullOr(Schema.String),
  color: Schema.NullOr(Schema.String),
  stock_number: Schema.NullOr(Schema.String),
  section: Schema.NullOr(Schema.String),
  row_number: Schema.NullOr(Schema.String),
  space: Schema.NullOr(Schema.String),
  condition_notes: Schema.NullOr(Schema.String),
  decode_source: Schema.Literals(["vin_decode_cache", "vpic_live", "manual"]),
  published_at: Schema.String,
  crushed_at: Schema.NullOr(Schema.String),
  updated_at: Schema.String,
});

const PhotoListRow = Schema.Struct({
  id: Schema.String,
  intake_vehicle_id: Schema.String,
  sha256: Schema.String,
  content_type: Schema.Literals(["image/jpeg", "image/png", "image/webp"]),
  bytes: Schema.Int,
  width: Schema.NullOr(Schema.Int),
  height: Schema.NullOr(Schema.Int),
  sort_order: Schema.Int,
});

const MemberListRow = Schema.Struct({
  id: Schema.String,
  user_id: Schema.String,
  name: Schema.String,
  email: Schema.String,
  role: Schema.Literals(["owner", "manager", "intake"]),
  status: Schema.Literals(["active", "revoked"]),
  created_at: Schema.String,
});

const InviteListRow = Schema.Struct({
  id: Schema.String,
  role: Schema.Literals(["owner", "manager", "intake"]),
  email: Schema.NullOr(Schema.String),
  expires_at: Schema.String,
  accepted_at: Schema.NullOr(Schema.String),
  revoked_at: Schema.NullOr(Schema.String),
  created_at: Schema.String,
});

const InviteLookupRow = Schema.Struct({
  id: Schema.String,
  yard_id: Schema.String,
  yard_name: Schema.String,
  city: Schema.String,
  state: Schema.String,
  role: Schema.Literals(["owner", "manager", "intake"]),
  email: Schema.NullOr(Schema.String),
  expires_at: Schema.String,
  accepted_at: Schema.NullOr(Schema.String),
  revoked_at: Schema.NullOr(Schema.String),
});

const DEFAULT_SECTIONS = ["Fresh Drop", "Import", "Domestic", "Trucks & SUV", "Euro"];

export function hashInviteToken(rawToken: string): string {
  return createHash("sha256").update(rawToken.trim()).digest("hex");
}

function parseSections(rawLotConfig: typeof YardWithRoleRow.Type.lot_config): string[] {
  const decoded = Schema.decodeUnknownOption(LotConfigSchema)(rawLotConfig);

  if (Option.isSome(decoded) && decoded.value.sections && decoded.value.sections.length > 0) {
    return [...decoded.value.sections];
  }

  return [...DEFAULT_SECTIONS];
}

function mapYardSummary(row: typeof YardWithRoleRow.Type): YardOsYardProfileSummary {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    serviceType: row.service_type,
    address: row.address,
    city: row.city,
    state: row.state,
    postalCode: row.postal_code,
    lat: row.lat,
    lng: row.lng,
    phone: row.phone,
    websiteUrl: row.website_url,
    status: row.status,
    livePublishingEnabled:
      row.status === "active" &&
      row.source === "yard_os" &&
      row.location_code !== null &&
      row.lat !== null &&
      row.lng !== null,
    sections: parseSections(row.lot_config),
    role: row.role,
  };
}

export const requireYardAccess = Effect.fnUntraced(function* (
  operator: YardOsOperator,
  yardId: string,
  allowedRoles: readonly YardOsRole[],
) {
  if (operator.isAdmin) return "owner" as const;

  const sql = yield* SqlClient.SqlClient;

  const rows = yield* sql`
    SELECT role FROM yard_os.yard_membership
    WHERE yard_id = ${yardId} AND user_id = ${operator.userId} AND status = 'active'
    LIMIT 1
  `.pipe(
    Effect.mapError(
      () =>
        new YardOsAccessError({
          status: 503,
          message: "Could not verify yard operator permissions right now.",
        }),
    ),
  );

  const role = Option.getOrElse(
    Schema.decodeUnknownOption(
      Schema.Array(Schema.Struct({ role: Schema.Literals(["owner", "manager", "intake"]) })),
    )(rows),
    () => [],
  )[0]?.role;

  if (!role || !allowedRoles.includes(role)) {
    return yield* new YardOsAccessError({
      status: 403,
      message: "You do not have operator permission for this yard action.",
    });
  }

  return role;
});

export const createYardProfile = Effect.fnUntraced(function* (
  operator: YardOsOperator,
  input: CreateYardProfileInput,
) {
  if (!operator.isAdmin) {
    return yield* new YardOsAccessError({
      status: 403,
      message: "Only Junkyard Index admins can create new Yard OS profiles.",
    });
  }

  const sql = yield* SqlClient.SqlClient;
  const nowMs = yield* Clock.currentTimeMillis;
  const nowIso = new Date(nowMs).toISOString();
  const stateAbbr = input.state.trim().toUpperCase();
  const region = Region.fromAbbr(stateAbbr);
  const resolvedState = region ? region.abbr : stateAbbr;
  const yardId = crypto.randomUUID();
  const activateLive = input.status === "active" && input.lat !== null && input.lng !== null;
  const sections = input.sections.length > 0 ? input.sections : DEFAULT_SECTIONS;

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const slugCheck =
        yield* sql`SELECT id FROM yard_os.yard_profile WHERE slug = ${input.slug} LIMIT 1`;

      if (slugCheck.length > 0) {
        return yield* new YardOsAccessError({
          status: 409,
          message: `A Yard OS profile with slug "${input.slug}" already exists.`,
        });
      }

      if (activateLive) {
        yield* sql`
          INSERT INTO inventory.yard (
            source, code, name, operator, address, city, state, postal_code, lat, lng,
            website_url, phone, email, updated_at
          ) VALUES (
            'yard_os', ${input.slug}, ${input.name.trim()}, ${input.name.trim()},
            ${input.address?.trim() || null}, ${input.city.trim()}, ${resolvedState},
            ${input.postalCode?.trim() || null}, ${input.lat}, ${input.lng},
            ${input.websiteUrl?.trim() || null}, ${input.phone?.trim() || null}, NULL, ${nowMs}
          )
          ON CONFLICT (source, code) DO UPDATE SET
            name = excluded.name,
            address = excluded.address,
            city = excluded.city,
            state = excluded.state,
            postal_code = excluded.postal_code,
            lat = excluded.lat,
            lng = excluded.lng,
            website_url = excluded.website_url,
            phone = excluded.phone,
            updated_at = excluded.updated_at
        `;
      }

      yield* sql`
        INSERT INTO yard_os.yard_profile (
          id, source, location_code, slug, name, service_type, address, city, state,
          postal_code, lat, lng, phone, website_url, lot_config, status, created_at, updated_at
        ) VALUES (
          ${yardId}, ${activateLive ? "yard_os" : null}, ${activateLive ? input.slug : null},
          ${input.slug}, ${input.name.trim()}, ${input.serviceType},
          ${input.address?.trim() || null}, ${input.city.trim()}, ${resolvedState},
          ${input.postalCode?.trim() || null}, ${input.lat}, ${input.lng},
          ${input.phone?.trim() || null}, ${input.websiteUrl?.trim() || null},
          ${JSON.stringify({ sections })}::jsonb, ${input.status},
          ${nowIso}::timestamptz, ${nowIso}::timestamptz
        )
      `;

      yield* sql`
        INSERT INTO yard_os.yard_membership (id, yard_id, user_id, role, status, created_at)
        VALUES (${crypto.randomUUID()}, ${yardId}, ${operator.userId}, 'owner', 'active', ${nowIso}::timestamptz)
        ON CONFLICT (yard_id, user_id) DO UPDATE SET role = 'owner', status = 'active', revoked_at = NULL
      `;

      return { yardId, slug: input.slug };
    }),
  );
});

export const createYardInvite = Effect.fnUntraced(function* (
  operator: YardOsOperator,
  input: CreateYardInviteInput,
): Effect.fn.Return<CreateYardInviteResponse, YardOsAccessError, SqlClient.SqlClient> {
  const actorRole = yield* requireYardAccess(operator, input.yardId, ["owner", "manager"]);

  if (!operator.isAdmin && actorRole === "manager" && input.role !== "intake") {
    return yield* new YardOsAccessError({
      status: 403,
      message:
        "Managers can only create intake-role invites. Ask a yard owner to invite managers or owners.",
    });
  }

  const sql = yield* SqlClient.SqlClient;
  const nowMs = yield* Clock.currentTimeMillis;
  const nowIso = new Date(nowMs).toISOString();
  const expiresIso = new Date(nowMs + input.expiresInHours * 3_600_000).toISOString();
  const rawToken = randomBytes(24).toString("base64url");
  const tokenHash = hashInviteToken(rawToken);
  const inviteId = crypto.randomUUID();
  const normalizedEmail = input.email?.trim().toLowerCase() || null;

  yield* sql`
    INSERT INTO yard_os.yard_invite (
      id, yard_id, token_hash, role, email, invited_by, expires_at, created_at
    ) VALUES (
      ${inviteId}, ${input.yardId}, ${tokenHash}, ${input.role}, ${normalizedEmail},
      ${operator.userId}, ${expiresIso}::timestamptz, ${nowIso}::timestamptz
    )
  `.pipe(
    Effect.mapError(
      () =>
        new YardOsAccessError({
          status: 503,
          message: "Could not save yard invite. Please try again.",
        }),
    ),
  );

  const invite: YardOsInviteSummary = {
    id: inviteId,
    role: input.role,
    email: normalizedEmail,
    expiresAt: expiresIso,
    acceptedAt: null,
    revokedAt: null,
    createdAt: nowIso,
  };

  return {
    invite,
    token: rawToken,
    invitePath: `/yard-os/invite/${rawToken}`,
  };
});

export const previewYardInvite = Effect.fnUntraced(function* (
  rawToken: string,
  operator: YardOsOperator | null,
): Effect.fn.Return<YardOsInvitePreviewResponse, never, SqlClient.SqlClient> {
  const token = rawToken.trim();

  if (token.length < 16 || token.length > 128) {
    return { kind: "invalid", reason: "This invite link is malformed or incomplete." };
  }

  const sql = yield* SqlClient.SqlClient;
  const nowMs = yield* Clock.currentTimeMillis;
  const tokenHash = hashInviteToken(token);

  const rows = yield* sql`
    SELECT i.id, i.yard_id, y.name AS yard_name, y.city, y.state, i.role, i.email,
      i.expires_at::text AS expires_at,
      i.accepted_at::text AS accepted_at,
      i.revoked_at::text AS revoked_at
    FROM yard_os.yard_invite i
    JOIN yard_os.yard_profile y ON y.id = i.yard_id
    WHERE i.token_hash = ${tokenHash}
    LIMIT 1
  `.pipe(Effect.option);

  if (Option.isNone(rows)) {
    return { kind: "invalid", reason: "Could not verify invite right now. Try again shortly." };
  }

  const invite = Option.getOrElse(
    Schema.decodeUnknownOption(Schema.Array(InviteLookupRow))(rows.value),
    () => [],
  )[0];

  if (!invite) {
    return { kind: "invalid", reason: "This Yard OS invite link was not found." };
  }

  if (invite.revoked_at !== null) {
    return { kind: "invalid", reason: "This invite has been revoked by the yard owner." };
  }

  if (invite.accepted_at !== null) {
    return { kind: "invalid", reason: "This single-use invite link has already been claimed." };
  }

  if (Date.parse(invite.expires_at) <= nowMs) {
    return {
      kind: "invalid",
      reason: "This invite link has expired. Ask the yard owner for a fresh QR code.",
    };
  }

  let alreadyMember = false;

  if (operator) {
    const memberRows = yield* sql`
      SELECT id FROM yard_os.yard_membership
      WHERE yard_id = ${invite.yard_id} AND user_id = ${operator.userId} AND status = 'active'
      LIMIT 1
    `.pipe(Effect.option);

    alreadyMember = Option.isSome(memberRows) && memberRows.value.length > 0;
  }

  return {
    kind: "valid",
    yardId: invite.yard_id,
    yardName: invite.yard_name,
    city: invite.city,
    state: invite.state,
    role: invite.role,
    expiresAt: invite.expires_at,
    authenticated: operator !== null,
    alreadyMember,
    emailRestricted: invite.email !== null,
  };
});

export const acceptYardInvite = Effect.fnUntraced(function* (
  rawToken: string,
  operator: YardOsOperator,
) {
  const sql = yield* SqlClient.SqlClient;
  const nowMs = yield* Clock.currentTimeMillis;
  const nowIso = new Date(nowMs).toISOString();
  const tokenHash = hashInviteToken(rawToken);

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const rows = yield* sql`
        SELECT i.id, i.yard_id, y.name AS yard_name, y.city, y.state, i.role, i.email,
          i.expires_at::text AS expires_at,
          i.accepted_at::text AS accepted_at,
          i.revoked_at::text AS revoked_at
        FROM yard_os.yard_invite i
        JOIN yard_os.yard_profile y ON y.id = i.yard_id
        WHERE i.token_hash = ${tokenHash}
        FOR UPDATE OF i
      `;

      const invite = Option.getOrElse(
        Schema.decodeUnknownOption(Schema.Array(InviteLookupRow))(rows),
        () => [],
      )[0];

      if (!invite) {
        return yield* new YardOsAccessError({
          status: 404,
          message: "Invite link not found.",
        });
      }

      if (invite.revoked_at !== null) {
        return yield* new YardOsAccessError({
          status: 400,
          message: "This invite link was revoked.",
        });
      }

      if (invite.accepted_at !== null) {
        return yield* new YardOsAccessError({
          status: 409,
          message: "This invite link has already been used.",
        });
      }

      if (Date.parse(invite.expires_at) <= nowMs) {
        return yield* new YardOsAccessError({
          status: 400,
          message: "This invite link has expired.",
        });
      }

      if (invite.email && invite.email.toLowerCase() !== operator.email.trim().toLowerCase()) {
        return yield* new YardOsAccessError({
          status: 403,
          message: "This invite is restricted to a different email address.",
        });
      }

      yield* sql`
        INSERT INTO yard_os.yard_membership (id, yard_id, user_id, role, status, created_at)
        VALUES (${crypto.randomUUID()}, ${invite.yard_id}, ${operator.userId}, ${invite.role}, 'active', ${nowIso}::timestamptz)
        ON CONFLICT (yard_id, user_id) DO UPDATE SET
          role = excluded.role,
          status = 'active',
          revoked_at = NULL
      `;

      yield* sql`
        UPDATE yard_os.yard_invite
        SET accepted_by = ${operator.userId}, accepted_at = ${nowIso}::timestamptz
        WHERE id = ${invite.id}
      `;

      return { yardId: invite.yard_id, yardName: invite.yard_name, role: invite.role };
    }),
  );
});

export const revokeYardMember = Effect.fnUntraced(function* (
  operator: YardOsOperator,
  input: RevokeYardMemberInput,
) {
  yield* requireYardAccess(operator, input.yardId, ["owner"]);

  const sql = yield* SqlClient.SqlClient;
  const nowIso = new Date(yield* Clock.currentTimeMillis).toISOString();

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      // Account deletion takes the same lock, so two departures cannot empty the yard.
      yield* sql`SELECT id FROM yard_os.yard_profile WHERE id = ${input.yardId} FOR NO KEY UPDATE`;

      const targetRows = yield* sql`
        SELECT role FROM yard_os.yard_membership
        WHERE id = ${input.memberId} AND yard_id = ${input.yardId} AND status = 'active'
        FOR UPDATE
      `;

      const targetRole = Option.getOrElse(
        Schema.decodeUnknownOption(
          Schema.Array(Schema.Struct({ role: Schema.Literals(["owner", "manager", "intake"]) })),
        )(targetRows),
        () => [],
      )[0]?.role;

      if (!targetRole) {
        return yield* new YardOsAccessError({
          status: 404,
          message: "Active yard member not found.",
        });
      }

      if (targetRole === "owner") {
        const owners = yield* sql`
          SELECT id FROM yard_os.yard_membership
          WHERE yard_id = ${input.yardId} AND role = 'owner' AND status = 'active'
        `;

        if (owners.length <= 1) {
          return yield* new YardOsAccessError({
            status: 400,
            message: "Cannot revoke the last active owner of a yard.",
          });
        }
      }

      const others = yield* sql`
        SELECT id FROM yard_os.yard_membership
        WHERE yard_id = ${input.yardId} AND id <> ${input.memberId} AND status = 'active'
        LIMIT 1
      `;

      if (others.length === 0) {
        return yield* new YardOsAccessError({
          status: 400,
          message: "Cannot revoke the last active member of a yard.",
        });
      }

      yield* sql`
        UPDATE yard_os.yard_membership
        SET status = 'revoked', revoked_at = ${nowIso}::timestamptz
        WHERE id = ${input.memberId} AND yard_id = ${input.yardId}
      `;
    }),
  );
});

export const revokeYardInvite = Effect.fnUntraced(function* (
  operator: YardOsOperator,
  input: RevokeYardInviteInput,
) {
  yield* requireYardAccess(operator, input.yardId, ["owner", "manager"]);

  const sql = yield* SqlClient.SqlClient;
  const nowIso = new Date(yield* Clock.currentTimeMillis).toISOString();

  const updated = yield* sql`
    UPDATE yard_os.yard_invite
    SET revoked_at = ${nowIso}::timestamptz
    WHERE id = ${input.inviteId} AND yard_id = ${input.yardId}
      AND accepted_at IS NULL AND revoked_at IS NULL
    RETURNING id
  `;

  if (updated.length === 0) {
    return yield* new YardOsAccessError({
      status: 404,
      message: "Pending invite not found.",
    });
  }
});

export const readYardOsWorkspace = Effect.fnUntraced(function* (
  operator: YardOsOperator | null,
  requestedYardId: string | null,
): Effect.fn.Return<YardOsWorkspaceResponse, never, SqlClient.SqlClient> {
  if (!operator) {
    return {
      authenticated: false,
      isAdmin: false,
      user: null,
      yards: [],
      selectedYard: null,
    };
  }

  const sql = yield* SqlClient.SqlClient;

  const yardRows = yield* (
    operator.isAdmin
      ? sql`
        SELECT y.id, y.slug, y.name, y.service_type, y.address, y.city, y.state,
          y.postal_code, y.lat::double precision AS lat, y.lng::double precision AS lng,
          y.phone, y.website_url, y.source, y.location_code, y.lot_config, y.status,
          coalesce(m.role, 'owner') AS role
        FROM yard_os.yard_profile y
        LEFT JOIN yard_os.yard_membership m
          ON m.yard_id = y.id AND m.user_id = ${operator.userId} AND m.status = 'active'
        ORDER BY y.created_at DESC
      `
      : sql`
        SELECT y.id, y.slug, y.name, y.service_type, y.address, y.city, y.state,
          y.postal_code, y.lat::double precision AS lat, y.lng::double precision AS lng,
          y.phone, y.website_url, y.source, y.location_code, y.lot_config, y.status,
          m.role
        FROM yard_os.yard_membership m
        JOIN yard_os.yard_profile y ON y.id = m.yard_id
        WHERE m.user_id = ${operator.userId} AND m.status = 'active'
        ORDER BY y.name ASC
      `
  ).pipe(Effect.option);

  const yards = Option.isSome(yardRows)
    ? Option.getOrElse(
        Schema.decodeUnknownOption(Schema.Array(YardWithRoleRow))(yardRows.value),
        () => [],
      ).map(mapYardSummary)
    : [];

  const selectedProfile =
    (requestedYardId
      ? yards.find((item) => item.id === requestedYardId || item.slug === requestedYardId)
      : undefined) ??
    yards[0] ??
    null;

  if (!selectedProfile) {
    return {
      authenticated: true,
      isAdmin: operator.isAdmin,
      user: { id: operator.userId, name: operator.name, email: operator.email },
      yards,
      selectedYard: null,
    };
  }

  const canManageTeam =
    operator.isAdmin || selectedProfile.role === "owner" || selectedProfile.role === "manager";

  const [vehicleRows, photoRows, demand, memberRows, inviteRows] = yield* Effect.all(
    [
      sql`
        SELECT id, yard_id, vin, status, year, make, model, trim, engine, transmission,
          drive_type, body_class, color, stock_number, section, row_number, space,
          condition_notes, decode_source,
          published_at::text AS published_at,
          crushed_at::text AS crushed_at,
          updated_at::text AS updated_at
        FROM yard_os.intake_vehicle
        WHERE yard_id = ${selectedProfile.id}
        ORDER BY published_at DESC
        LIMIT 200
      `.pipe(Effect.option),
      sql`
        SELECT id, intake_vehicle_id, sha256, content_type, bytes, width, height, sort_order
        FROM yard_os.intake_photo
        WHERE yard_id = ${selectedProfile.id}
        ORDER BY sort_order ASC
      `.pipe(Effect.option),
      readLocalBuyerDemand(selectedProfile.lat, selectedProfile.lng),
      canManageTeam
        ? sql`
            SELECT m.id, m.user_id, u.name, u.email, m.role, m.status,
              m.created_at::text AS created_at
            FROM yard_os.yard_membership m
            JOIN auth."user" u ON u.id = m.user_id
            WHERE m.yard_id = ${selectedProfile.id} AND m.status = 'active'
            ORDER BY m.created_at ASC
          `.pipe(Effect.option)
        : Effect.succeed(Option.none()),
      canManageTeam
        ? sql`
            SELECT id, role, email,
              expires_at::text AS expires_at,
              accepted_at::text AS accepted_at,
              revoked_at::text AS revoked_at,
              created_at::text AS created_at
            FROM yard_os.yard_invite
            WHERE yard_id = ${selectedProfile.id}
              AND accepted_at IS NULL
              AND revoked_at IS NULL
            ORDER BY created_at DESC
            LIMIT 25
          `.pipe(Effect.option)
        : Effect.succeed(Option.none()),
    ],
    { concurrency: "unbounded" },
  );

  const photosByVehicle = new Map<string, YardOsPhotoRef[]>();

  if (Option.isSome(photoRows)) {
    const decodedPhotos = Option.getOrElse(
      Schema.decodeUnknownOption(Schema.Array(PhotoListRow))(photoRows.value),
      () => [],
    );

    for (const row of decodedPhotos) {
      const list = photosByVehicle.get(row.intake_vehicle_id) ?? [];
      list.push({
        id: row.id,
        sha256: row.sha256,
        url: photoPrefix + row.sha256,
        contentType: row.content_type,
        bytes: row.bytes,
        width: row.width,
        height: row.height,
        sortOrder: row.sort_order,
      });
      photosByVehicle.set(row.intake_vehicle_id, list);
    }
  }

  const vehicles: YardOsLiveVehicle[] = Option.isSome(vehicleRows)
    ? Option.getOrElse(
        Schema.decodeUnknownOption(Schema.Array(VehicleListRow))(vehicleRows.value),
        () => [],
      ).map((row) => ({
        id: row.id,
        yardId: row.yard_id,
        vin: row.vin,
        status: row.status,
        year: row.year,
        make: row.make,
        model: row.model,
        trim: row.trim,
        engine: row.engine,
        transmission: row.transmission,
        driveType: row.drive_type,
        bodyClass: row.body_class,
        color: row.color,
        stockNumber: row.stock_number,
        section: row.section,
        row: row.row_number,
        space: row.space,
        conditionNotes: row.condition_notes,
        decodeSource: row.decode_source,
        publishedAt: row.published_at,
        crushedAt: row.crushed_at,
        updatedAt: row.updated_at,
        photos: photosByVehicle.get(row.id) ?? [],
      }))
    : [];

  const members: YardOsMemberSummary[] = Option.isSome(memberRows)
    ? Option.getOrElse(
        Schema.decodeUnknownOption(Schema.Array(MemberListRow))(memberRows.value),
        () => [],
      ).map((row) => ({
        id: row.id,
        userId: row.user_id,
        name: row.name,
        email: row.email,
        role: row.role,
        status: row.status,
        createdAt: row.created_at,
      }))
    : [];

  const invites: YardOsInviteSummary[] = Option.isSome(inviteRows)
    ? Option.getOrElse(
        Schema.decodeUnknownOption(Schema.Array(InviteListRow))(inviteRows.value),
        () => [],
      ).map((row) => ({
        id: row.id,
        role: row.role,
        email: row.email,
        expiresAt: row.expires_at,
        acceptedAt: row.accepted_at,
        revokedAt: row.revoked_at,
        createdAt: row.created_at,
      }))
    : [];

  return {
    authenticated: true,
    isAdmin: operator.isAdmin,
    user: { id: operator.userId, name: operator.name, email: operator.email },
    yards,
    selectedYard: {
      profile: selectedProfile,
      vehicles,
      demand,
      members,
      invites,
    },
  };
});

function detectUploadedImageType(bytes: Uint8Array): "image/jpeg" | "image/png" | null {
  if (bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)
    return "image/jpeg";

  if (
    bytes.byteLength >= 8 &&
    Buffer.from(bytes.subarray(0, 8)).equals(Buffer.from("89504e470d0a1a0a", "hex"))
  )
    return "image/png";

  return null;
}

export const uploadYardOsPhoto = Effect.fnUntraced(function* (
  operator: YardOsOperator,
  yardId: string,
  bytes: Uint8Array,
  bucket: DonorPhotoWriter,
): Effect.fn.Return<UploadedPhotoResponse, YardOsAccessError, SqlClient.SqlClient> {
  yield* requireYardAccess(operator, yardId, ["owner", "manager", "intake"]);

  if (!Schema.is(photoSize)(bytes.byteLength)) {
    return yield* new YardOsAccessError({
      status: 400,
      message: "Photo must be between 1 byte and 4 MB.",
    });
  }

  const contentType = detectUploadedImageType(bytes);

  if (!contentType) {
    return yield* new YardOsAccessError({
      status: 400,
      message: "Photo must be a valid JPEG or PNG image.",
    });
  }

  const sha256 = createHash("sha256").update(bytes).digest("hex");

  const stored = yield* bucket
    .put("donor-photos/" + sha256, bytes, { httpMetadata: { contentType } })
    .pipe(Effect.provide(RuntimeContext.phantom), Effect.option);

  if (Option.isNone(stored)) {
    return yield* new YardOsAccessError({
      status: 503,
      message: "Photo storage is temporarily unavailable. Your draft stays intact; retry upload.",
    });
  }

  return {
    sha256,
    contentType,
    bytes: bytes.byteLength,
    url: photoPrefix + sha256,
  };
});
