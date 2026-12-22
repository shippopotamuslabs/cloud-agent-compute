// ENC-1013 slice A dashboard UI: the Account page GitHub widget
// (status, register, unregister with inline confirm, plain error
// surfacing) and the Environments create form Repository field,
// driven against a fake fetch with happy-dom + testing-library.

import { test } from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { AccountPage } from "../src/web/pages/AccountPage.js";
import { EnvironmentsPage } from "../src/web/pages/EnvironmentsPage.js";
import { setupReactDomEnv } from "./helpers/react-dom-env.js";

const USAGE = {
  tenantId: "tenant-a",
  period: { from: "2026-11-17T00:00:00.000Z", to: "2026-12-17T00:00:00.000Z" },
  rateCardVersion: "v1-10c-per-hour",
  currency: "USD",
  totals: { sessions: 0, setupSessions: 0, verifyRuns: 0, lifetimeMs: 0, activeMs: 0, minutes: 0, activeMinutes: 0, costMicros: 0 },
  byProvider: [],
};

function buttonByText(container: HTMLElement, text: string): HTMLButtonElement {
  const btn = Array.from(container.querySelectorAll("button")).find((b) => b.textContent === text);
  assert.ok(btn, `button "${text}" rendered`);
  return btn;
}

test("account GitHub widget: status, register flow, unregister confirm flow", { timeout: 30_000 }, async () => {
  let connected = false;
  const posts: { url: string; body: unknown }[] = [];
  const dom = await setupReactDomEnv({
    initialUrl: "http://localhost/account",
    fetchImpl: async (url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (url.startsWith("/api/usage?")) return { ok: true, json: async () => USAGE };
      if (url === "/api/account/github-installation" && method === "GET") {
        return {
          ok: true,
          json: async () =>
            connected
              ? { installationId: "555", accountLogin: "tenant-a-org", accountId: "777", registeredAt: "2026-12-17T00:00:00.000Z" }
              : { installationId: null, accountLogin: null, accountId: null, registeredAt: null },
        };
      }
      if (url === "/api/account/github-installation" && method === "POST") {
        posts.push({ url, body: JSON.parse(String(init?.body ?? "{}")) });
        connected = true;
        return { ok: true, status: 201, json: async () => ({ installationId: "555" }) };
      }
      if (url === "/api/account/github-installation/unregister" && method === "POST") {
        posts.push({ url, body: null });
        connected = false;
        return { ok: true, json: async () => ({ ok: true }) };
      }
      throw new Error(`unexpected fetch: ${method} ${url}`);
    },
  });
  try {
    const view = dom.render(
      React.createElement(AccountPage, {
        account: { tenantId: "tenant-a", kind: "tenant", entitlement: "entitled", managementApiVersion: 1 },
        accountResolved: true,
      }),
    );
    await dom.flush(30);
    let text = view.container.textContent || "";
    assert.ok(text.includes("GitHub is not connected"), "not-connected status copy rendered");
    assert.equal(text.includes("—"), false, "widget copy carries no em dashes");

    const input = view.container.querySelector("#github-installation-id") as HTMLInputElement;
    assert.ok(input, "installation id input rendered");
    dom.fireEvent.change(input, { target: { value: "555" } });
    await dom.flush(10);
    dom.fireEvent.click(buttonByText(view.container, "Connect GitHub"));
    await dom.flush(30);
    assert.deepEqual(posts[0], { url: "/api/account/github-installation", body: { installationId: "555" } });
    text = view.container.textContent || "";
    assert.ok(text.includes("Connected as tenant-a-org"), "connected status names the login");

    dom.fireEvent.click(buttonByText(view.container, "Disconnect GitHub"));
    await dom.flush(10);
    text = view.container.textContent || "";
    assert.ok(text.includes("Confirm disconnect"), "inline confirm gates the unregister");
    dom.fireEvent.click(buttonByText(view.container, "Confirm disconnect"));
    await dom.flush(30);
    assert.deepEqual(posts[1], { url: "/api/account/github-installation/unregister", body: null });
    text = view.container.textContent || "";
    assert.ok(text.includes("GitHub is not connected"), "status returns to not-connected after unregister");
  } finally {
    await dom.cleanup();
  }
});

test("account GitHub widget: register error surfaces verbatim", { timeout: 30_000 }, async () => {
  const dom = await setupReactDomEnv({
    initialUrl: "http://localhost/account",
    fetchImpl: async (url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (url.startsWith("/api/usage?")) return { ok: true, json: async () => USAGE };
      if (url === "/api/account/github-installation" && method === "GET") {
        return { ok: true, json: async () => ({ installationId: null, accountLogin: null, accountId: null, registeredAt: null }) };
      }
      if (url === "/api/account/github-installation" && method === "POST") {
        return { ok: false, status: 400, json: async () => ({ error: "github app installation could not be verified" }) };
      }
      throw new Error(`unexpected fetch: ${method} ${url}`);
    },
  });
  try {
    const view = dom.render(
      React.createElement(AccountPage, {
        account: { tenantId: "tenant-a", kind: "tenant", entitlement: "entitled", managementApiVersion: 1 },
        accountResolved: true,
      }),
    );
    await dom.flush(30);
    const input = view.container.querySelector("#github-installation-id") as HTMLInputElement;
    dom.fireEvent.change(input, { target: { value: "999" } });
    await dom.flush(10);
    dom.fireEvent.click(buttonByText(view.container, "Connect GitHub"));
    await dom.flush(30);
    const text = view.container.textContent || "";
    assert.ok(text.includes("github app installation could not be verified"), "API error text rendered plainly");
  } finally {
    await dom.cleanup();
  }
});

test("environments create form: Repository field submits the repo slug", { timeout: 30_000 }, async () => {
  const bodies: unknown[] = [];
  const dom = await setupReactDomEnv({
    initialUrl: "http://localhost/environments",
    fetchImpl: async (url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (url === "/api/environments" && method === "GET") return { ok: true, json: async () => [] };
      if (url === "/api/environments" && method === "POST") {
        bodies.push(JSON.parse(String(init?.body ?? "{}")));
        return { ok: true, status: 201, json: async () => ({ ok: true, session_id: "s1", environment: "dash-env", provider: "local", repo: "shippopotamuslabs/stratum" }) };
      }
      throw new Error(`unexpected fetch: ${method} ${url}`);
    },
  });
  try {
    const view = dom.render(
      React.createElement(EnvironmentsPage, { refreshTick: 0, onPendingCountChange: () => {} }),
    );
    await dom.flush(30);
    const text = view.container.textContent || "";
    assert.ok(text.includes("Repository"), "Repository label rendered");
    assert.ok(text.includes("Connect GitHub on the Account page first"), "connect-first helper text rendered");

    const nameInput = view.container.querySelector("#env-create-name") as HTMLInputElement;
    const repoInput = view.container.querySelector("#env-create-repo") as HTMLInputElement;
    assert.ok(nameInput && repoInput, "create form inputs rendered");
    dom.fireEvent.change(nameInput, { target: { value: "dash-env" } });
    dom.fireEvent.change(repoInput, { target: { value: "shippopotamuslabs/stratum" } });
    await dom.flush(10);
    const form = view.container.querySelector("form.env-create-form") as HTMLFormElement;
    assert.ok(form, "create form rendered");
    dom.fireEvent.submit(form);
    await dom.flush(30);
    assert.deepEqual(bodies, [{ environment: "dash-env", repo: "shippopotamuslabs/stratum" }]);
  } finally {
    await dom.cleanup();
  }
});
