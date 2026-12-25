import { expect, test } from "bun:test";
import server from "@junkyard-index/hosted-cloud-web/server";

test("a refused Discord link explains itself on the notification settings page", async () => {
  const settings = {
    user: { id: "user-1", name: "Driver", email: "driver@example.invalid", image: null },
    billing: "active-full",
    discord: { linked: false, discordId: null, appInstalled: false, appInstallUrl: null },
    location: { mode: "auto", zipCode: null, lat: null, lng: null },
  };

  const render = async (search: string) => {
    const response = await server.fetch(
      new Request("https://example.test/settings/notifications" + search, {
        headers: {
          "user-agent": "Mozilla/5.0",
          "x-jyi-settings-state": encodeURIComponent(JSON.stringify(settings)),
        },
      }),
      {
        context: {
          apiFetch: async () => {
            throw new Error("Unexpected document API read");
          },
        },
      },
    );

    expect(response.status).toBe(200);

    return response.text();
  };

  const refused = await render("?error=account_already_linked_to_different_user");

  expect(refused).toContain("already linked to a different Junkyard Index account");
  expect(refused).toContain("Connect Discord account");
  expect(await render("")).not.toContain('role="alert"');
});
