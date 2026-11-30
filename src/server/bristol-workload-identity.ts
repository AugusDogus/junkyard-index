import { getVercelOidcTokenSync, verifyVercelOidcToken } from "@vercel/oidc";
import { bristolProject, bristolTeam } from "./bristol-log-access";

export async function productionBristolIdentity() {
  const token = getVercelOidcTokenSync();
  await verifyVercelOidcToken(token, {
    projectId: bristolProject,
    ownerId: bristolTeam,
    environment: "production",
    subject:
      "owner:augies-projects:project:junkyard-index:environment:production",
    issuer: [
      "https://oidc.vercel.com",
      "https://oidc.vercel.com/augies-projects",
    ],
    audience: "https://vercel.com/augies-projects",
    algorithms: ["RS256"],
  });
  return token;
}
