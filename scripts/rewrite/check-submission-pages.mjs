import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { chromium } from "playwright-core";

const [directory, address] = process.argv.slice(2);
const origin = new URL(address);
assert.ok(
  origin.protocol === "https:" && origin.hostname.endsWith(".localhost"),
  "Use the printed Portless HTTPS origin.",
);
const manifest = JSON.parse(
  await readFile(join(directory, "manifest.json"), "utf8"),
);

async function archive(path) {
  const rows = manifest.filter(
    (row) => row.path === path && row.origin === "https://junkyardindex.com",
  );
  assert.equal(rows.length, 1, path);
  const [row] = rows;
  const bytes = gunzipSync(await readFile(join(directory, row.file)));
  assert.equal(
    createHash("sha256").update(bytes).digest("hex"),
    row.sha256,
    path,
  );
  return { status: row.status, html: bytes.toString("utf8") };
}

// Parse the archived response inertly. Next scripts and linked assets never run.
function documentContract(html) {
  const doc = new DOMParser().parseFromString(html, "text/html");
  const text = (element) => element?.textContent.trim().replace(/\s+/gu, " ");
  return {
    title: doc.title,
    canonical: doc.querySelector("[rel=canonical]")?.href,
    meta: Array.from(doc.querySelectorAll("meta[name], meta[property]"))
      .filter((m) => m.name !== "next-size-adjust")
      .map((m) => [m.name || m.getAttribute("property"), m.content])
      .sort(),
    structured: Array.from(
      doc.querySelectorAll('script[type="application/ld+json"]'),
      (s) => JSON.parse(s.textContent),
    ),
    heading: text(doc.querySelector("main h1")),
    introduction: text(doc.querySelector("main h1 + p")),
    fields: Array.from(
      doc.querySelectorAll("main input, main textarea"),
      (field) => ({
        id: field.id,
        label: text(doc.querySelector('label[for="' + field.id + '"]')),
        type: field.type,
        required: field.required,
        minimum: field.minLength,
        maximum: field.maxLength,
        placeholder: field.placeholder,
        rows: field.getAttribute("rows"),
        hint: text(field.parentElement.querySelector("p")),
      }),
    ),
    action: text(doc.querySelector("main button")),
  };
}

const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH || chromium.executablePath(),
});
try {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
    ignoreHTTPSErrors: true,
  });
  await context.route("**/*", (route) =>
    new URL(route.request().url()).origin === origin.origin
      ? route.continue()
      : route.abort(),
  );
  const page = await context.newPage();
  const sitemap = await archive("/sitemap.xml");
  const candidateSitemap = await (
    await page.request.get(new URL("/sitemap.xml", origin).href)
  ).text();

  for (const path of ["/contact", "/request-yard"]) {
    const contact = path === "/contact";
    const expected = await archive(path);
    const productionUrl = "<loc>https://junkyardindex.com" + path + "</loc>";
    assert.equal(
      candidateSitemap.includes(productionUrl),
      sitemap.html.includes(productionUrl),
      path,
    );
    const candidate = await page.request.get(
      new URL(path + "/index.html", origin).href,
    );
    assert.equal(candidate.status(), expected.status);
    assert.deepEqual(
      await page.evaluate(documentContract, await candidate.text()),
      await page.evaluate(documentContract, expected.html),
      path,
    );
    const prefill = Promise.withResolvers();
    await page.route("**/api/forms/email", async (route) => {
      await prefill.promise;
      await route.fulfill({ json: { email: "account@example.invalid" } });
    });
    let release = Promise.withResolvers();
    let received = Promise.withResolvers();
    let answer;
    await page.route("**/api" + path, async (route) => {
      received.resolve(route.request().postDataJSON());
      await release.promise;
      if (answer) await route.fulfill(answer);
      else await route.abort();
    });
    await page.goto(new URL(path, origin).href);
    await page.waitForSelector("astro-island:not([ssr])");
    const email = page.getByLabel(contact ? "Email" : "Your email", {
      exact: true,
    });
    if (contact) await email.fill("typed@example.invalid");
    const filled = page.waitForResponse("**/api/forms/email");
    prefill.resolve();
    await filled;
    if (!contact)
      await page.waitForFunction(
        () =>
          document.querySelector("#email").value === "account@example.invalid",
      );
    assert.equal(
      await email.inputValue(),
      contact ? "typed@example.invalid" : "account@example.invalid",
    );
    assert.ok(
      await email.evaluate(
        (el) => Number.parseFloat(getComputedStyle(el).fontSize) >= 16,
      ),
    );
    const name = page.getByLabel(contact ? "Name" : "Yard name", {
      exact: true,
    });
    await name.fill("Fixture");
    const message = "A fixture message for the test inbox.";
    if (contact) {
      await page.getByLabel("Message", { exact: true }).fill(message);
      assert.equal(
        await page.locator("#message-count").innerText(),
        message.length + "/5000 characters",
      );
    } else
      await page.getByLabel("Website", { exact: true }).fill(" yard.example ");
    const action = page.getByRole("button", {
      name: contact ? "Send Message" : "Submit Request",
    });
    const payload = contact
      ? { name: "Fixture", email: "typed@example.invalid", message }
      : {
          yardName: "Fixture",
          requesterEmail: "account@example.invalid",
          website: "yard.example",
        };
    for (answer of [
      { status: 400, json: { error: "Field rejected" } },
      null,
      { status: 200, json: { unrelated: true } },
      { status: 200, json: contact ? { success: true } : { id: randomUUID() } },
    ]) {
      release = Promise.withResolvers();
      received = Promise.withResolvers();
      await action.click();
      assert.deepEqual(await received.promise, payload);
      assert.ok(await name.isDisabled());
      assert.ok(
        await page
          .getByRole("button", {
            name: contact ? "Sending..." : "Submitting...",
          })
          .isDisabled(),
      );
      release.resolve();
      if (!answer || answer.status === 400 || answer.json.unrelated) {
        await page.getByRole("alert").waitFor();
        assert.equal(
          await page.getByRole("alert").innerText(),
          answer?.status === 400
            ? "Field rejected"
            : contact
              ? "Failed to send message. Please try again."
              : "Failed to submit request. Please try again.",
        );
        assert.equal(await name.inputValue(), "Fixture");
      }
    }
    await page
      .getByRole("heading", {
        name: contact ? "Message Sent!" : "Request Received!",
      })
      .waitFor();
    await page
      .getByRole("button", {
        name: contact ? "Send Another Message" : "Request Another Yard",
      })
      .click();
    assert.equal(await name.inputValue(), "");
    assert.equal(await email.inputValue(), "account@example.invalid");
    await page.unroute("**/api/forms/email");
    await page.unroute("**/api" + path);
    console.log(
      path +
        " matched the archived head, fields and sitemap entry, plus pending, rejection, network failure, malformed acknowledgement, success and repeat.",
    );
  }
} finally {
  await browser.close();
}
