// Pure-logic coverage for the provider-replay E2E layer (src/e2e/mockserver/). The record/check flow
// itself is validated end-to-end against the real MockServer container by the E2E suite; these tests
// pin the three pieces that must be correct BEFORE a run and can't be observed from a green E2E:
//   1. mode parsing (a typo must fail loud, not silently fall back to record),
//   2. the fixture-normalization transform (strip volatile request matchers — the difference between
//      every strict replay 599-ing and a clean offline match),
//   3. MCP response parsing (MockServer answers as raw JSON or a single SSE frame).

import * as assert from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as zlib from "node:zlib";

import { extractJsonRpc } from "../e2e/mockserver/mcpClient.js";
import { RECORDED_FEEDBACK_ID } from "../review/feedbackId.js";
import {
  localBootstrapFor,
  nativeMockServerDockerArgs,
  normalizingProxyPlan,
  normalizeCapturedResponses,
  recordsRequest,
  stripVolatileRequestMatchers,
  unwrapExpectations,
  withoutRetriedFailures,
} from "../e2e/mockserver/MockServerController.js";
import { isFixtureRequest } from "../e2e/mockserver/fixtureRoutes.js";
import {
  E2E_DRIVERS,
  filterPairs,
  fixtureFileName,
  pairLabel,
  resolveMode,
} from "../e2e/mockserver/mode.js";
import { mockProxyEnv, resolveMockProxy } from "../e2e/mockserver/proxyEnv.js";
import {
  isPairetoTool,
  normalizeRequestBody,
  normalizeClaudeBody,
  normalizeCodexBody,
  normalizeKiroBody,
} from "../e2e/proxy/normalize.js";
import { decodeRequestBody, isEventStreamContentType } from "../e2e/proxy/normalizingProxy.js";
import { CODEX_CHECK_ACCOUNT_ID } from "../e2e/sandbox.js";

import { readPlanTurn as readPlanTurnFrom } from "../plugins/agent-plugin/com.openai.codex/planTurn.js";

interface NormalizedTool {
  description?: string;
  parameters?: unknown;
}

/** A normalized body's tools keyed by name — the inventory is sorted, so position means nothing. */
function toolsByName(normalizedBody: string): Map<string, NormalizedTool> {
  const { tools } = JSON.parse(normalizedBody) as {
    tools?: Array<NormalizedTool & { name: string }>;
  };
  return new Map((tools ?? []).map((tool) => [tool.name, tool]));
}

suite("provider-replay: mode parsing", () => {
  test("defaults to record when unset", () => {
    assert.strictEqual(resolveMode({}), "record");
  });

  test("parses record/check case-insensitively", () => {
    assert.strictEqual(resolveMode({ PAIRETO_E2E_MODE: "record" }), "record");
    assert.strictEqual(resolveMode({ PAIRETO_E2E_MODE: "CHECK" }), "check");
  });

  test("rejects the removed live mode and unknown modes", () => {
    assert.throws(() => resolveMode({ PAIRETO_E2E_MODE: "live" }), /invalid/);
    assert.throws(() => resolveMode({ PAIRETO_E2E_MODE: "replay" }), /invalid/);
  });

  test("the fixture is namespaced per (case, driver)", () => {
    assert.strictEqual(fixtureFileName("fullflow", "claudecode"), "fullflow.claudecode.json");
    assert.strictEqual(fixtureFileName("plan-only", "codex"), "plan-only.codex.json");
  });
});

suite("provider-replay: matrix selection", () => {
  const matrix = ["fullflow", "plan-only"].flatMap((testCase) =>
    E2E_DRIVERS.map((driver) => ({
      label: pairLabel(testCase, driver),
      testCase,
      driver,
    })),
  );
  const labels = (pairs: { label: string }[]): string[] => pairs.map((pair) => pair.label);

  test("includes every supported terminal harness", () => {
    assert.deepStrictEqual(E2E_DRIVERS, ["claudecode", "codex", "kiro", "opencode", "pi"]);
  });

  test("a pair is labelled with its case and a driver tag, which is its suite title", () => {
    assert.strictEqual(pairLabel("fullflow", "codex"), "fullflow @codex");
  });

  test("no filter selects the whole matrix", () => {
    assert.strictEqual(filterPairs(matrix, {}).length, 2 * E2E_DRIVERS.length);
  });

  test("a driver tag selects that driver across every case", () => {
    assert.deepStrictEqual(labels(filterPairs(matrix, { grep: "@codex" })), [
      "fullflow @codex",
      "plan-only @codex",
    ]);
  });

  test("a case name selects every driver of that case", () => {
    assert.deepStrictEqual(labels(filterPairs(matrix, { grep: "^fullflow " })), [
      "fullflow @claudecode",
      "fullflow @codex",
      "fullflow @kiro",
      "fullflow @opencode",
      "fullflow @pi",
    ]);
  });

  test("the driver tag cannot match a driver whose name merely contains it", () => {
    assert.deepStrictEqual(labels(filterPairs(matrix, { fgrep: "@codex" })), [
      "fullflow @codex",
      "plan-only @codex",
    ]);
  });

  test("a pattern that matches no pair selects nothing, rather than everything", () => {
    assert.deepStrictEqual(filterPairs(matrix, { grep: "@nosuchdriver" }), []);
  });
});

suite("provider-replay: recorded endpoints", () => {
  test("only conversation endpoints are recorded", () => {
    for (const driver of ["claudecode", "codex", "opencode", "pi"] as const) {
      assert.strictEqual(
        recordsRequest(driver, { path: "/backend-api/wham/usage" }),
        false,
        driver,
      );
      assert.strictEqual(
        recordsRequest(driver, { path: "/backend-api/wham/rate-limit-reset-credits" }),
        false,
        driver,
      );
    }
    assert.strictEqual(recordsRequest("claudecode", { path: "/v1/messages" }), true);
    assert.strictEqual(recordsRequest("codex", { path: "/backend-api/codex/responses" }), true);
    assert.strictEqual(recordsRequest("opencode", { path: "/backend-api/codex/responses" }), true);
  });

  test("records only Kiro model inference on its shared AWS path", () => {
    const request = (target: string) => ({
      path: "/",
      headers: { "x-amz-target": [target] },
    });
    assert.strictEqual(
      recordsRequest("kiro", request("KiroRuntimeService.GenerateAssistantResponse")),
      true,
    );
    // Kiro proxies MCP JSON-RPC through this operation, and `tools/list` rides on it: a replay that
    // cannot answer it never learns Paireto's tools exist and diverges from the recorded run.
    assert.strictEqual(recordsRequest("kiro", request("KiroRuntimeService.InvokeMCP")), true);
    // Recorded because their answers end up inside the next request: the feature configuration
    // decides the advertised tool inventory, the model catalogue supplies the display name Kiro
    // writes into its own system prompt.
    assert.ok(recordsRequest("kiro", request("KiroRuntimeService.GetFeatureConfiguration")));
    assert.ok(recordsRequest("kiro", request("KiroControlPlaneBearerService.ListAvailableModels")));
    assert.strictEqual(
      recordsRequest("kiro", request("AmazonCodeWhispererService.GetProfile")),
      false,
    );
    assert.strictEqual(recordsRequest("kiro", { path: "/v1/responses" }), true);
  });

  // Codex refuses to start a turn without them, so dropping them from the cassette only works if the
  // bootstrap answers them locally.
  test("Codex's account endpoints are answered from the local bootstrap", () => {
    const paths = localBootstrapFor("codex")
      .map((entry) => entry.httpRequest.path)
      .sort();
    assert.deepStrictEqual(paths, [
      "/backend-api/wham/accounts/check",
      "/backend-api/wham/rate-limit-reset-credits",
      "/backend-api/wham/usage",
    ]);

    const usage = localBootstrapFor("codex").find(
      (entry) => entry.httpRequest.path === "/backend-api/wham/usage",
    );
    const body = JSON.parse(String(usage?.httpResponse.body)) as {
      plan_type: string;
      rate_limit: { allowed: boolean };
    };
    assert.strictEqual(body.rate_limit.allowed, true, "the run must not be rate-limited");
    assert.ok(!/pro|plus|team|enterprise/i.test(body.plan_type), "states no real subscription");
  });

  test("Codex's workspace routing discovery finds the check-mode account without a constraint", () => {
    const check = localBootstrapFor("codex").find(
      (entry) => entry.httpRequest.path === "/backend-api/wham/accounts/check",
    );
    const body = JSON.parse(String(check?.httpResponse.body)) as {
      accounts: Array<{
        id: string;
        workspace_backend_origin: string;
        account_routing_override: string;
      }>;
    };
    assert.deepStrictEqual(
      body.accounts.map((account) => [
        account.id,
        account.workspace_backend_origin,
        account.account_routing_override,
      ]),
      [[CODEX_CHECK_ACCOUNT_ID, "NO_CONSTRAINT", "NO_CONSTRAINT"]],
    );
  });
});

suite("provider-replay: fixture normalization", () => {
  test("normalizes Kiro request identities without using the Codex schema", () => {
    const first = normalizeKiroBody(
      JSON.stringify({
        conversationId: "conversation-a",
        agentContinuationId: "continuation-a",
        messages: [{ toolUseId: "tool-a", text: "Keep this prompt" }],
      }),
    );
    const second = normalizeKiroBody(
      JSON.stringify({
        conversationId: "conversation-b",
        agentContinuationId: "continuation-b",
        messages: [{ toolUseId: "tool-b", text: "Keep this prompt" }],
      }),
    );
    assert.strictEqual(first, second);
    assert.ok(first.includes("Keep this prompt"));
  });

  // kiro-cli 2.20 added rootConversationId, a per-run `sess_<uuid>`. Left alone it is the one field
  // that differs between the run that recorded a cassette and every run that replays it.
  test("normalizes the Kiro root conversation id", () => {
    const withRoot = (id: string) =>
      normalizeKiroBody(
        JSON.stringify({ conversationId: "conversation-a", rootConversationId: id }),
      );

    assert.strictEqual(
      withRoot("sess_11111111-1111-4111-8111-111111111111"),
      withRoot("sess_22222222-2222-4222-8222-222222222222"),
    );
    assert.ok(!withRoot("sess_11111111-1111-4111-8111-111111111111").includes("sess_"));
  });

  test("normalizes the Kiro per-run ids in a responses request's metadata", () => {
    const withIds = (session: string, continuation: string) =>
      normalizeKiroBody(
        JSON.stringify({
          metadata: {
            "kiro:agent_mode": "vibe",
            "kiro:conversation_id": session,
            "kiro:root_conversation_id": session,
            "kiro:agent_continuation_id": continuation,
          },
        }),
      );

    const first = withIds(
      "sess_11111111-1111-4111-8111-111111111111",
      "33333333-3333-4333-8333-333333333333",
    );
    assert.strictEqual(
      first,
      withIds("sess_22222222-2222-4222-8222-222222222222", "44444444-4444-4444-8444-444444444444"),
    );
    assert.ok(!first.includes("sess_"));
    assert.ok(first.includes("vibe"));
  });

  // normalizeKiroBody walks every object, so an array named `tools` that is NOT an inventory (a tool
  // result quoting one, say) must be left exactly as it is — sorting it would reorder content.
  test("leaves an array named tools alone when it is not an inventory", () => {
    const body = JSON.stringify({
      conversationState: {
        history: [{ userInputMessage: { content: "x", tools: ["zebra", "apple"] } }],
      },
    });

    const parsed = JSON.parse(normalizeKiroBody(body)) as {
      conversationState: { history: Array<{ userInputMessage: { tools: string[] } }> };
    };
    assert.deepStrictEqual(parsed.conversationState.history[0].userInputMessage.tools, [
      "zebra",
      "apple",
    ]);
  });

  // The recorder sends the account's profile ARN and replay sends a fake one.
  // The ARN also spells out an AWS account id, so it must not reach a committed cassette.
  test("drops the Kiro profile ARN, which differs between runs and names an account", () => {
    const withArn = normalizeKiroBody(
      JSON.stringify({
        origin: "KIRO_CLI",
        version: "2.18.0",
        profileArn: "arn:aws:codewhisperer:us-east-1:699475941385:profile/EHGA3GRVQMUK",
      }),
    );
    const withoutArn = normalizeKiroBody(JSON.stringify({ origin: "KIRO_CLI", version: "2.18.0" }));

    assert.strictEqual(withArn, withoutArn);
    assert.ok(!withArn.includes("699475941385"));
  });

  // Kiro advertises its built-in tools with full JSON Schemas, and which ones it offers depends on
  // what its account/governance lookup answered — a check run reaches none of that, so the schemas
  // it sends differ from the recording. Reduce them the way the other harnesses are reduced.
  test("reduces Kiro's built-in tool inventory but keeps Paireto's own tools whole", () => {
    const inventory = (tools: unknown[]): string =>
      JSON.stringify({
        conversationState: {
          currentMessage: {
            userInputMessage: { userInputMessageContext: { tools } },
          },
        },
      });
    const builtin = (name: string, property: string): unknown => ({
      toolSpecification: {
        name,
        description: `does ${property} things on ${name}`,
        inputSchema: { json: { type: "object", properties: { [property]: { type: "string" } } } },
      },
    });
    const paireto = {
      toolSpecification: {
        name: "paireto_start_guided_review",
        description: "Hand a review plan to the human reviewer and wait for feedback.",
        inputSchema: { json: { type: "object", properties: { changesets: { type: "array" } } } },
      },
    };

    // The recorder is signed in and is offered remote_web_search; the credential-free replay is not,
    // so an entitled tool must not reach the match key.
    const recorded = normalizeKiroBody(
      inventory([builtin("web_search", "query"), builtin("remote_web_search", "query"), paireto]),
    );
    const replayed = normalizeKiroBody(inventory([paireto, builtin("web_search", "command")]));

    assert.strictEqual(recorded, replayed, "a churning built-in schema must not break replay");
    assert.ok(recorded.includes("web_search"), "a tool that stops being offered must break replay");
    assert.ok(
      recorded.includes("Hand a review plan to the human reviewer"),
      "Paireto's own tool keeps its description, so a regression in it breaks replay",
    );
    assert.ok(
      recorded.includes("changesets"),
      "Paireto's own tool keeps its schema, so a lost parameter breaks replay",
    );
  });

  test("normalizes feedback ids in prompts, tool input, and tool output", () => {
    const body = (feedbackId: string): string =>
      JSON.stringify({
        messages: [
          { role: "user", content: `Feedback ID: ${feedbackId}\nPlease fix this.` },
          {
            role: "assistant",
            content: [{ type: "tool_use", input: { feedbackId } }],
          },
          { role: "user", content: `Reply added to feedback ${feedbackId}.` },
        ],
      });
    // The shape production mints: 21 characters of nanoid's default alphabet.
    const first = body("V1StGXR8_Z5jdHi6B-myT");
    const second = body("bSdaFxG9-2Qm7HvKzLpRn");

    for (const driver of ["claudecode", "codex", "opencode"]) {
      const normalized = normalizeRequestBody(driver, first);
      assert.strictEqual(normalized, normalizeRequestBody(driver, second));
      assert.ok(normalized.includes(RECORDED_FEEDBACK_ID), "the ID is replaced, not dropped");
      assert.ok(!normalized.includes("V1StGXR8"), `${driver} left a volatile ID in the match key`);
      assert.strictEqual(
        normalizeRequestBody(driver, normalized),
        normalized,
        "normalizing an already-normalized body must change nothing",
      );
    }
  });

  test("normalizes feedback workflow wording and bundled review skill text", () => {
    const feedbackBody = (instruction: string): string =>
      JSON.stringify({
        messages: [
          {
            role: "user",
            content: `Code review feedback received from the user:\n\n${instruction}\n\nFeedback ID: V1StGXR8_Z5jdHi6B-myT\nsrc/a.ts:1 [COMMENT]\nFix this.`,
          },
        ],
      });
    assert.strictEqual(
      normalizeRequestBody("codex", feedbackBody("Address these comments.")),
      normalizeRequestBody("codex", feedbackBody("Address every item and call both tools.")),
    );

    const skillBody = (instruction: string): string =>
      JSON.stringify({
        input: [
          {
            type: "input_text",
            text: `---\nname: paireto-review\ndescription: Review.\n---\n\n# Paireto Review\n\n${instruction}`,
          },
        ],
      });
    assert.strictEqual(
      normalizeRequestBody("codex", skillBody("Old workflow.")),
      normalizeRequestBody("codex", skillBody("New workflow.")),
    );

    const guidedCommandBody = (instruction: string): string =>
      JSON.stringify({
        messages: [
          {
            role: "user",
            content: [
              {
                type: "text",
                text: `Prepare a review plan so a human can review these changes, then hand it to Paireto.\n\n${instruction}\n\nARGUMENTS: Review the working tree.`,
              },
            ],
          },
        ],
      });
    assert.strictEqual(
      normalizeRequestBody("claudecode", guidedCommandBody("Old workflow.")),
      normalizeRequestBody("claudecode", guidedCommandBody("New workflow.")),
    );

    const guidedSkillBody = (instruction: string): string =>
      JSON.stringify({
        input: [
          {
            type: "input_text",
            text: `---\nname: paireto-guided-review\ndescription: Guided review.\n---\n\n${instruction}`,
          },
        ],
      });
    assert.strictEqual(
      normalizeRequestBody("codex", guidedSkillBody("Old workflow.")),
      normalizeRequestBody("codex", guidedSkillBody("New workflow.")),
    );
  });

  const exchange = (body: string, statusCode: number) => ({
    httpRequest: { method: "POST", path: "/backend-api/codex/responses", body },
    httpResponse: { statusCode },
  });

  test("drops a failed attempt whose identical request a retry answered", () => {
    const answered = exchange("turn", 200);
    assert.deepStrictEqual(withoutRetriedFailures([exchange("turn", 503), answered]), [answered]);
  });

  test("keeps a failure no retry answered, so replay returns what the harness saw", () => {
    const title = exchange("title", 400);
    const turn = exchange("turn", 200);
    assert.deepStrictEqual(withoutRetriedFailures([title, turn]), [title, turn]);
  });

  test("keeps every successful or redirected capture", () => {
    const list = [exchange("a", 200), exchange("b", 302)];
    assert.deepStrictEqual(withoutRetriedFailures(list), list);
  });

  test("a failed /responses answer keeps the content type it was recorded with", () => {
    const [failed] = normalizeCapturedResponses(
      [
        {
          httpRequest: { method: "POST", path: "/backend-api/codex/responses" },
          httpResponse: {
            statusCode: 400,
            headers: { "content-type": ["application/json"] },
            body: '{"detail":"Bad Request"}',
          },
        },
      ],
      "opencode",
    );
    assert.deepStrictEqual(failed.httpResponse?.headers, { "Content-Type": ["application/json"] });
  });

  test("reduces each request matcher to method/path/body, dropping volatile headers", () => {
    const list = [
      {
        httpRequest: {
          method: "POST",
          path: "/v1/messages",
          headers: {
            Host: ["host.docker.internal:55038"],
            accept: ["*/*"],
            Cookie: ["session=must-never-be-stored"],
          },
          keepAlive: true,
          secure: false,
          protocol: "HTTP_1_1",
          localAddress: "172.17.0.2:1080",
          remoteAddress: "192.168.65.1:17747",
          body: '{"model":"m","messages":[]}',
        },
        httpResponse: { statusCode: 200 },
      },
    ];
    const [exp] = stripVolatileRequestMatchers(list);
    assert.deepStrictEqual(exp.httpRequest, {
      method: "POST",
      path: "/v1/messages",
      body: '{"model":"m","messages":[]}',
    });
    // the response side is untouched
    assert.deepStrictEqual((list[0] as { httpResponse?: unknown }).httpResponse, {
      statusCode: 200,
    });
  });

  test("keeps only Kiro's operation header so POST root requests remain distinct", () => {
    const [exp] = stripVolatileRequestMatchers(
      [
        {
          httpRequest: {
            method: "POST",
            path: "/",
            headers: {
              authorization: ["Bearer must-never-be-stored"],
              "x-amz-target": ["KiroRuntimeService.GenerateAssistantResponse"],
            },
            body: "{}",
          },
        },
      ],
      "kiro",
    );
    assert.deepStrictEqual(exp.httpRequest, {
      method: "POST",
      path: "/",
      headers: {
        "x-amz-target": ["KiroRuntimeService.GenerateAssistantResponse"],
      },
      body: "{}",
    });
  });

  test("omits body when the recorded request had none, and tolerates a missing matcher", () => {
    const [withNoBody, noMatcher] = stripVolatileRequestMatchers([
      { httpRequest: { method: "GET", path: "/v1/models" } },
      {},
    ]);
    assert.deepStrictEqual(withNoBody.httpRequest, { method: "GET", path: "/v1/models" });
    assert.deepStrictEqual(noMatcher, {});
  });

  test("unwraps the shapes raw_retrieve can return", () => {
    const one = { httpRequest: { method: "POST", path: "/x" } };
    assert.deepStrictEqual(unwrapExpectations([one]), [one]);
    assert.deepStrictEqual(unwrapExpectations({ data: [one] }), [one]);
    assert.deepStrictEqual(unwrapExpectations({ expectations: [one] }), [one]);
  });

  test("whitelists only Content-Type in stored responses and drops every cookie value", () => {
    const [codex] = normalizeCapturedResponses(
      [
        {
          httpRequest: { method: "POST", path: "/backend-api/codex/responses" },
          httpResponse: {
            statusCode: 200,
            cookies: { session: "must-never-be-stored" },
            headers: {
              "content-type": ["application/json"],
              "Set-Cookie": ["session=must-never-be-stored; HttpOnly"],
              "x-future-provider-secret": ["also-must-never-be-stored"],
            },
          },
        },
      ],
      "codex",
    );
    assert.deepStrictEqual(codex.httpResponse?.headers, {
      "Content-Type": ["text/event-stream; charset=utf-8"],
    });
    assert.strictEqual(codex.httpResponse?.cookies, undefined);

    const [claude] = normalizeCapturedResponses(
      [
        {
          httpRequest: { method: "POST", path: "/v1/messages" },
          httpResponse: {
            statusCode: 200,
            cookies: { account: "must-never-be-stored" },
            headers: {
              "Content-Type": ["text/event-stream; charset=utf-8"],
              "set-cookie": ["account=must-never-be-stored"],
              "request-id": ["not-needed-for-replay"],
            },
          },
        },
      ],
      "claudecode",
    );
    assert.deepStrictEqual(claude.httpResponse?.headers, {
      "Content-Type": ["text/event-stream; charset=utf-8"],
    });
    assert.strictEqual(claude.httpResponse?.cookies, undefined);
  });

  test("stores a UTF-8 stream body that MockServer captured as Latin-1 as real UTF-8", () => {
    const captured = (body: string) =>
      normalizeCapturedResponses(
        [
          {
            httpRequest: { method: "POST", path: "/v1/responses" },
            httpResponse: {
              statusCode: 200,
              headers: { "content-type": ["text/event-stream"] },
              body,
            },
          },
        ],
        "kiro",
      )[0].httpResponse?.body;

    const utf8 = 'data: {"delta":"I see—the files ✔ exist"}\n\n';
    const latin1Read = Buffer.from(utf8, "utf8").toString("latin1");

    assert.strictEqual(captured(latin1Read), utf8);
    assert.strictEqual(captured(utf8), utf8);
    assert.strictEqual(captured("data: plain ascii\n\n"), "data: plain ascii\n\n");
    assert.strictEqual(captured("café at the résumé"), "café at the résumé");
  });

  test("normalizes Claude runtime policy, tool inventory, cache metadata, and workflow results", () => {
    const normalized = JSON.parse(
      normalizeClaudeBody(
        JSON.stringify({
          model: "claude-haiku-4-5",
          metadata: { session_id: "volatile" },
          system: "volatile environment",
          tools: [
            { name: "new-cli-tool", description: "prose that churns every CLI release" },
            {
              name: "mcp__paireto__paireto_review",
              description: "prose",
              input_schema: { type: "object", properties: { reviewId: { type: "string" } } },
            },
          ],
          mcp_servers: [{ name: "account-server", url: "https://volatile" }],
          thinking: { type: "enabled", budget_tokens: 1234 },
          context_management: { edits: [] },
          temperature: 1,
          output_config: { effort: "high" },
          messages: [
            {
              role: "assistant",
              content: [
                {
                  type: "tool_use",
                  id: "write-1",
                  name: "Write",
                  input: { file_path: "/tmp/home/plans/plan-random-slug.md" },
                  cache_control: { type: "ephemeral" },
                },
              ],
            },
            {
              role: "user",
              content: [
                {
                  type: "tool_result",
                  tool_use_id: "write-1",
                  content: "File written to /tmp/home/plans/plan-random-slug.md (151 bytes)",
                  cache_control: { type: "ephemeral" },
                },
              ],
            },
            {
              role: "assistant",
              content: [
                {
                  type: "tool_use",
                  id: "exit-1",
                  name: "ExitPlanMode",
                  input: {
                    plan: "volatile repeated plan",
                    planFilePath: "/tmp/home/plans/plan-random-slug.md",
                  },
                },
              ],
            },
          ],
        }),
      ),
    );
    assert.strictEqual(normalized.model, "claude-haiku-4-5");
    assert.strictEqual(normalized.metadata, null);
    assert.strictEqual(normalized.system, null);
    // The inventory is REDUCED, not erased: every tool keeps its name (sorted, since order varies),
    // and Paireto's own tool is kept whole so a broken definition still fails replay.
    assert.deepStrictEqual(normalized.tools, [
      {
        name: "mcp__paireto__paireto_review",
        description: "prose",
        input_schema: { type: "object", properties: { reviewId: { type: "string" } } },
      },
      { name: "new-cli-tool" },
    ]);
    assert.deepStrictEqual(normalized.mcp_servers, [{ name: "account-server" }]);
    assert.strictEqual(normalized.thinking, undefined);
    assert.strictEqual(normalized.context_management, undefined);
    assert.strictEqual(normalized.temperature, undefined);
    assert.strictEqual(normalized.output_config, undefined);
    assert.strictEqual(normalized.messages[0].content[0].cache_control, undefined);
    assert.strictEqual(normalized.messages[1].content[0].cache_control, undefined);
    assert.strictEqual(normalized.messages[1].content[0].content, "WRITE_RESULT_NORMALIZED");
    assert.strictEqual(
      normalized.messages[0].content[0].input.file_path,
      "/tmp/home/plans/plan-NORMALIZED.md",
    );
    assert.deepStrictEqual(normalized.messages[2].content[0].input, {});
  });

  // A credential-free check run gets one fewer <system-reminder> than a subscription record run, so
  // the match key has to survive the difference in block count.
  test("a differing number of system-reminders produces the same match key", () => {
    const withReminders = (count: number): string =>
      JSON.stringify({
        model: "m",
        messages: [
          {
            role: "user",
            content: [
              ...Array.from({ length: count }, () => ({
                type: "text",
                text: "<system-reminder>account-specific noise</system-reminder>",
              })),
              { type: "text", text: "\n" },
              { type: "text", text: "Plan how to add hello.txt" },
            ],
          },
        ],
      });

    assert.strictEqual(
      normalizeClaudeBody(withReminders(3)),
      normalizeClaudeBody(withReminders(4)),
    );
    // …while every block with real content survives.
    const kept = JSON.parse(normalizeClaudeBody(withReminders(3))) as {
      messages: Array<{ content: Array<{ text: string }> }>;
    };
    assert.deepStrictEqual(
      kept.messages[0].content.map((b) => b.text),
      ["Plan how to add hello.txt"],
    );
  });

  test("normalizes Codex account context and custom-tool envelopes without erasing output", () => {
    const raw = JSON.stringify({
      client_metadata: { volatile: true },
      instructions: "volatile",
      prompt_cache_key: "volatile",
      reasoning: { effort: "high" },
      user: "account-id",
      input: [
        {
          role: "developer",
          content: [
            { type: "input_text", text: "stable" },
            { type: "input_text", text: "<environment_context>machine</environment_context>" },
          ],
        },
        {
          role: "developer",
          content: [
            { type: "input_text", text: "<collaboration_mode>transition</collaboration_mode>" },
          ],
        },
        {
          type: "custom_tool_call_output",
          output: [{ type: "input_text", text: "generated envelope" }, { text: "stable output" }],
          internal_chat_message_metadata_passthrough: { volatile: true },
        },
      ],
    });
    const normalized = JSON.parse(normalizeCodexBody(raw));
    assert.strictEqual(normalized.client_metadata, undefined);
    assert.strictEqual(normalized.instructions, undefined);
    assert.strictEqual(normalized.prompt_cache_key, undefined);
    assert.strictEqual(normalized.reasoning, undefined);
    assert.strictEqual(normalized.user, undefined);
    assert.strictEqual(normalized.input.length, 2);
    assert.strictEqual(
      normalized.input[0].content[1].text,
      "<environment_context>NORMALIZED</environment_context>",
    );
    assert.strictEqual(normalized.input[1].internal_chat_message_metadata_passthrough, undefined);
    assert.strictEqual(normalized.input[1].output[0].text, "NORMALIZED");
    assert.strictEqual(normalized.input[1].output[1].text, "stable output");
  });

  // Claude 2.1.251 reports the id of the message it is answering. It is the provider's own handle
  // for the previous response, so it differs on every run and nothing in these tests reads it.
  test("blanks Claude's request diagnostics", () => {
    const body = (previous: string | null): string =>
      JSON.stringify({
        model: "claude-haiku-4-5",
        diagnostics: { previous_message_id: previous },
        messages: [{ role: "user", content: "keep me" }],
      });

    assert.strictEqual(
      normalizeClaudeBody(body("msg_011CeaudBVrnmr8t4KVe949Y")),
      normalizeClaudeBody(body(null)),
    );
    assert.ok(normalizeClaudeBody(body(null)).includes("keep me"));
  });

  test("normalizes timestamps in Codex directory listings", () => {
    const body = (time: string, name = "src"): string =>
      JSON.stringify({
        input: [
          {
            type: "function_call",
            call_id: "call_1",
            name: "bash",
            arguments: JSON.stringify({ command: "ls -la && ls -la src" }),
          },
          {
            type: "function_call_output",
            call_id: "call_1",
            output: `total 4\ndrwxr-xr-x 2 root root 4096 Aug 14 ${time} ${name}`,
          },
        ],
      });

    assert.strictEqual(normalizeCodexBody(body("09:38")), normalizeCodexBody(body("10:19")));
    assert.notStrictEqual(
      normalizeCodexBody(body("09:38")),
      normalizeCodexBody(body("09:38", "docs")),
    );
  });

  // Codex 0.151 runs shell commands through its `exec` custom tool, whose command sits in the
  // JavaScript it evaluates and whose output comes back as parts. Left unread, the wall-clock
  // timestamps of an `ls -l` go into the cassette and it stops matching a minute later.
  test("normalizes timestamps in a Codex exec directory listing", () => {
    const body = (time: string, name = "hello.txt"): string =>
      JSON.stringify({
        input: [
          {
            type: "custom_tool_call",
            call_id: "call_1",
            name: "exec",
            input:
              'const r = await tools.exec_command({cmd:"ls -l hello.txt",\n"workdir":"/tmp"});',
          },
          {
            type: "custom_tool_call_output",
            call_id: "call_1",
            output: [
              { type: "input_text", text: "NORMALIZED" },
              { type: "input_text", text: `-rw-r--r-- 1 root root 3 Aug 31 ${time} ${name}\n` },
            ],
          },
        ],
      });

    assert.strictEqual(normalizeCodexBody(body("13:43")), normalizeCodexBody(body("13:52")));
    assert.notStrictEqual(
      normalizeCodexBody(body("13:43")),
      normalizeCodexBody(body("13:43", "bye.txt")),
    );
  });

  // A listing reached through `&&` is still a listing. The agent checks a file's contents and then
  // lists it in one command, and only the listing half prints — carrying the run's wall clock.
  test("normalizes a listing timestamp when the command reaches ls part way through", () => {
    const body = (time: string): string =>
      JSON.stringify({
        input: [
          {
            type: "custom_tool_call",
            call_id: "call_1",
            name: "exec",
            input:
              'await tools.exec_command({cmd:"test \\"$(cat note.txt)\\" = note && ls -l note.txt"});',
          },
          {
            type: "custom_tool_call_output",
            call_id: "call_1",
            output: [
              { type: "input_text", text: "NORMALIZED" },
              { type: "input_text", text: `-rw-r--r-- 1 root root 5 Aug 31 ${time} note.txt\n` },
            ],
          },
        ],
      });

    assert.strictEqual(normalizeCodexBody(body("13:43")), normalizeCodexBody(body("14:00")));
  });

  test("a listing of the temp root ignores the scratch folders other E2E runs leave there", () => {
    const body = (siblings: string[]): string =>
      JSON.stringify({
        input: [
          {
            type: "custom_tool_call",
            call_id: "call_1",
            name: "exec",
            input: 'await tools.exec_command({cmd:"ls -la /private/tmp && ls -la skills"});',
          },
          {
            type: "custom_tool_call_output",
            call_id: "call_1",
            output: [
              { type: "input_text", text: "NORMALIZED" },
              {
                type: "input_text",
                text: [
                  "total 12",
                  ...siblings.map((name) => `drwxr-xr-x 2 root root 4096 Aug 31 13:43 ${name}`),
                  "-rw-r--r-- 1 root root 5 Aug 31 13:43 SKILL.md",
                  "",
                ].join("\n"),
              },
            ],
          },
        ],
      });

    assert.strictEqual(
      normalizeCodexBody(body(["pai-e2e-claude-home", "pai-e2e-codex-home", "paireto-e2e-codex"])),
      normalizeCodexBody(
        body([
          "pai-e2e-claude-home",
          "pai-e2e-codex-home",
          "pai-e2e-kiro-home",
          "pai-state-SFGf8l",
          "paireto-e2e-codex",
        ]),
      ),
    );
    assert.notStrictEqual(
      normalizeCodexBody(body(["notes"])),
      normalizeCodexBody(body(["other"])),
      "folders outside the E2E scratch namespace still count",
    );
  });

  test("orders parallel tool results by id, so a race between two commands cannot change the key", () => {
    const body = (first: string, second: string): string =>
      JSON.stringify({
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "keep me first" },
              { type: "tool_result", tool_use_id: first, content: `out-${first}` },
              { type: "tool_result", tool_use_id: second, content: `out-${second}` },
            ],
          },
        ],
      });

    const normalized = normalizeClaudeBody(body("toolu_a", "toolu_b"));
    assert.strictEqual(normalized, normalizeClaudeBody(body("toolu_b", "toolu_a")));
    const parsed = JSON.parse(normalized) as {
      messages: Array<{ content: Array<{ type: string; tool_use_id?: string; content?: string }> }>;
    };
    const blocks = parsed.messages[0].content;
    assert.strictEqual(blocks[0].type, "text", "ordinary content must not be reordered");
    assert.deepStrictEqual(
      blocks.slice(1).map((b) => b.tool_use_id),
      ["toolu_a", "toolu_b"],
    );
    // Each result must still carry ITS OWN output — sorting moves whole blocks, never their contents.
    assert.strictEqual(blocks[1].content, "out-toolu_a");
    assert.strictEqual(blocks[2].content, "out-toolu_b");
  });

  test("trims only trailing whitespace from a tool result, so a stray blank line cannot miss", () => {
    const body = (suffix: string): string =>
      JSON.stringify({
        messages: [
          {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "t", content: `1\tline\n2\t}${suffix}` }],
          },
        ],
      });

    assert.strictEqual(normalizeClaudeBody(body("")), normalizeClaudeBody(body("\n\n")));
    const parsed = JSON.parse(normalizeClaudeBody(body("\n\n"))) as {
      messages: Array<{ content: Array<{ content: string }> }>;
    };
    // Interior newlines and indentation are the model's actual input — only the tail goes.
    assert.strictEqual(parsed.messages[0].content[0].content, "1\tline\n2\t}");
  });

  test("collapses the Codex plugin-cache version, so a plugin bump alone cannot invalidate a cassette", () => {
    const body = (version: string): string =>
      JSON.stringify({
        input: [
          {
            type: "message",
            role: "user",
            content: [
              {
                type: "input_text",
                text: `<hook_prompt hook_run_id="stop:8:/tmp/home/plugins/cache/paireto/paireto/${version}/hooks/hooks.json">go</hook_prompt>`,
              },
            ],
          },
        ],
      });

    assert.strictEqual(normalizeCodexBody(body("0.5.7")), normalizeCodexBody(body("0.9.12")));
    assert.ok(normalizeCodexBody(body("0.5.7")).includes("paireto/paireto/VERSION/hooks"));
    // The path still has to be there — only its version segment is noise.
    assert.ok(normalizeCodexBody(body("0.5.7")).includes("plugins/cache/paireto"));
  });

  // Codex stamps a fresh `msg_<uuidv7>` on every conversation item, so a replayed body could never
  // match verbatim; renumbering keeps distinct ids distinct and their call/output pairing intact.
  test("scrubs the plugin version out of a Codex hook_run_id", () => {
    // Codex names the staged plugin's hooks.json in every hook_run_id, and that path carries the
    // plugin version — so without this a routine version bump invalidates every recorded body that
    // carries a hook prompt.
    const body = (version: string): string =>
      JSON.stringify({
        input: [
          {
            type: "message",
            content: [
              {
                type: "input_text",
                text: `<hook_prompt hook_run_id="stop:8:/home/plugins/cache/paireto/paireto/${version}/hooks/hooks.json">go</hook_prompt>`,
              },
            ],
          },
        ],
      });

    const normalized = normalizeCodexBody(body("0.5.7"));
    assert.strictEqual(normalized, normalizeCodexBody(body("9.9.9")));
    assert.ok(normalized.includes("cache/paireto/paireto/VERSION/hooks/hooks.json"));
    assert.ok(!normalized.includes("0.5.7"));
  });

  test("renumbers Codex per-run item ids, preserving their pairing", () => {
    const body = (runId: string): string =>
      JSON.stringify({
        input: [
          { type: "message", id: `msg_${runId}-a`, role: "developer", content: [] },
          { type: "function_call", id: `fc_${runId}-b`, call_id: `call_${runId}-c` },
          { type: "function_call_output", call_id: `call_${runId}-c`, output: "stable" },
        ],
      });

    const first = normalizeCodexBody(body("019fdc69"));
    assert.strictEqual(first, normalizeCodexBody(body("019fdc62")));

    const parsed = JSON.parse(first) as {
      input: Array<{ id?: string; call_id?: string; output?: string }>;
    };
    assert.notStrictEqual(parsed.input[0].id, parsed.input[1].id, "distinct ids stay distinct");
    assert.strictEqual(
      parsed.input[1].call_id,
      parsed.input[2].call_id,
      "a call still pairs with its output",
    );
    assert.strictEqual(parsed.input[2].output, "stable", "content is untouched");
  });

  test("keeps Paireto's Responses tool schema but drops built-in tool schema churn", () => {
    const pairetoSchema = { type: "object", properties: { plan: { type: "string" } } };
    const raw = JSON.stringify({
      tools: [
        {
          type: "function",
          name: "paireto_submit_plan",
          description: "Open plan review",
          parameters: pairetoSchema,
        },
        {
          type: "function",
          name: "bash",
          description: "Run a command",
          parameters: { type: "object", properties: { command: { type: "string" } } },
        },
      ],
      input: [{ role: "user", content: [{ type: "input_text", text: "plan" }] }],
    });
    const tools = toolsByName(normalizeCodexBody(raw));
    // A broken paireto_submit_plan schema must still fail replay.
    assert.deepStrictEqual(tools.get("paireto_submit_plan")?.parameters, pairetoSchema);
    assert.ok(tools.has("bash"));
    assert.strictEqual(tools.get("bash")?.parameters, undefined);
  });

  // tmux types the prompt and then sends Enter separately. Claude Code 2.1.258 began keeping that
  // keystroke in the composer, so the same prompt arrives with a leading carriage return — content
  // the user never typed, and no reason to expire a cassette.
  test("a typed prompt matches whether or not the harness kept the Enter keystroke", () => {
    const body = (text: string): string =>
      JSON.stringify({
        messages: [{ role: "user", content: [{ type: "text", text }] }],
      });

    assert.strictEqual(
      normalizeClaudeBody(body("\rPlan how to add a file")),
      normalizeClaudeBody(body("Plan how to add a file")),
    );
    // Only the leading keystroke goes: a carriage return inside the prompt is content.
    assert.notStrictEqual(
      normalizeClaudeBody(body("Plan how\rto add a file")),
      normalizeClaudeBody(body("Plan howto add a file")),
    );
  });

  // Codex advertises its built-ins in an `additional_tools` developer item, not the top-level
  // `tools` field, and rewrites their prose on its own release schedule — 0.152.0 reworded `exec`
  // and expired every Codex cassette. Each version bump can do the same, so that prose cannot be
  // part of the match key.
  test("drops Codex additional_tools prose but keeps the advertised names", () => {
    const body = (execProse: string): string =>
      JSON.stringify({
        input: [
          {
            type: "additional_tools",
            role: "developer",
            tools: [
              {
                type: "namespace",
                name: "functions",
                description: "namespace prose",
                tools: [
                  { type: "custom", name: "exec", description: execProse },
                  { type: "function", name: "wait", description: "Wait", parameters: {} },
                ],
              },
            ],
          },
        ],
      });

    assert.strictEqual(
      normalizeCodexBody(body("Run JavaScript code — 0.151.0 wording")),
      normalizeCodexBody(body("Run JavaScript code — 0.152.0 wording")),
    );

    const namespaces = (
      JSON.parse(normalizeCodexBody(body("either"))) as {
        input: Array<{ tools: Array<{ name: string; tools: Array<{ name: string }> }> }>;
      }
    ).input[0].tools;
    assert.deepStrictEqual(
      namespaces[0].tools.map((tool) => tool.name),
      ["exec", "wait"],
      "a built-in that stops being offered must still break replay",
    );
    assert.strictEqual(
      JSON.stringify(namespaces).includes("Run JavaScript code"),
      false,
      "built-in prose is dropped",
    );
  });

  // The advertised order varies between runs, so a match key that preserved it would 599
  // intermittently. The Claude path has always sorted; the Responses path must too.
  test("sorts the Responses tool inventory, so a reordered advertisement still matches", () => {
    const tool = (name: string): unknown => ({
      type: "function",
      name,
      description: "prose",
      parameters: { type: "object" },
    });
    const body = (names: string[]): string => JSON.stringify({ tools: names.map(tool) });

    assert.strictEqual(
      normalizeCodexBody(body(["bash", "paireto_submit_plan", "write"])),
      normalizeCodexBody(body(["write", "bash", "paireto_submit_plan"])),
    );
    // A tool that stops being offered must still break replay.
    assert.notStrictEqual(
      normalizeCodexBody(body(["bash", "write"])),
      normalizeCodexBody(body(["bash", "paireto_submit_plan", "write"])),
    );
  });

  // A cassette recorded on one machine has to replay on another: built-in descriptions state the
  // host OS and shell, and Codex's skills block enumerates whatever SKILL.md files that host can see.
  test("drops host-dependent built-in tool descriptions but keeps Paireto's", () => {
    const body = (os: string): string =>
      JSON.stringify({
        tools: [
          { type: "function", name: "bash", description: `Be aware: OS: ${os}`, parameters: {} },
          { type: "function", name: "paireto_submit_plan", description: "Open plan review" },
        ],
      });

    assert.strictEqual(normalizeCodexBody(body("linux")), normalizeCodexBody(body("darwin")));

    const tools = toolsByName(normalizeCodexBody(body("linux")));
    assert.strictEqual(tools.get("bash")?.description, undefined, "built-in description dropped");
    assert.strictEqual(
      tools.get("paireto_submit_plan")?.description,
      "Open plan review",
      "Paireto's is kept",
    );
  });

  test("normalizes Codex's host-dependent skills block", () => {
    const body = (skills: string): string =>
      JSON.stringify({
        input: [
          {
            role: "developer",
            content: [
              { type: "input_text", text: `<skills_instructions>${skills}</skills_instructions>` },
            ],
          },
        ],
      });

    assert.strictEqual(
      normalizeCodexBody(body("one skill at /workspace")),
      normalizeCodexBody(body("many skills at /Users/dev")),
    );
  });

  test("recognises Paireto's own tools across each harness's naming", () => {
    for (const name of [
      "paireto_submit_plan",
      "paireto_review",
      "mcp__paireto__paireto_review",
      "mcp__plugin_paireto_bridge__paireto_review",
    ]) {
      assert.strictEqual(isPairetoTool(name), true, name);
    }
    for (const name of ["bash", "Write", "ExitPlanMode", "update_plan"]) {
      assert.strictEqual(isPairetoTool(name), false, name);
    }
  });
});

// `find` and `ls` report a directory in the order the filesystem walks it, which differs between
// machines holding an identical tree — so a cassette recorded on one host missed on another, and the
// diff named only the shuffled listing. Order is the one dimension that cannot reproduce; every path
// in the listing still has to.
suite("provider-replay: directory listing order", () => {
  const turn = (command: string, listing: string): string =>
    JSON.stringify({
      messages: [
        {
          role: "assistant",
          content: [{ type: "tool_use", id: "toolu_1", name: "Bash", input: { command } }],
        },
        {
          role: "user",
          content: [{ tool_use_id: "toolu_1", type: "tool_result", content: listing }],
        },
      ],
    });
  const FIND = "find docs src -type f 2>/dev/null | head -20";

  test("the same listing keys the same however the filesystem walked it", () => {
    assert.strictEqual(
      normalizeClaudeBody(turn(FIND, "docs/changelog.md\nsrc/ui/button.ts\nsrc/auth/login.ts")),
      normalizeClaudeBody(turn(FIND, "docs/changelog.md\nsrc/auth/login.ts\nsrc/ui/button.ts")),
    );
  });

  test("a find that the command reaches part way through is still a listing", () => {
    const command =
      "rg --files docs src | sort && find docs src -type f -maxdepth 5 -print -exec sed -n '1,220p' {} \\;";
    const prefix = "docs/changelog.md\nsrc/auth/login.ts\nsrc/auth/session.ts\n";
    const login = "src/auth/login.ts\nexport function login() {}";
    const session = "src/auth/session.ts\nexport function newSession() {}";
    assert.strictEqual(
      normalizeClaudeBody(turn(command, `${prefix}${login}\n${session}`)),
      normalizeClaudeBody(turn(command, `${prefix}${session}\n${login}`)),
    );
  });

  test("a listing that gained or lost a path still differs", () => {
    const three = normalizeClaudeBody(turn(FIND, "a.ts\nb.ts\nc.ts"));
    assert.notStrictEqual(three, normalizeClaudeBody(turn(FIND, "a.ts\nb.ts")));
    assert.notStrictEqual(three, normalizeClaudeBody(turn(FIND, "a.ts\nb.ts\nd.ts")));
  });

  test("output of any other command keeps the order it was produced in", () => {
    // Ordering carries meaning nearly everywhere else — a git log is the obvious case.
    const log = "git log --oneline -10";
    assert.notStrictEqual(
      normalizeClaudeBody(turn(log, "ed76240 second\n802f70f initial")),
      normalizeClaudeBody(turn(log, "802f70f initial\ned76240 second")),
    );
  });
});

suite("provider-replay: Codex replay turn correlation", () => {
  let dir: string;

  setup(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "paireto-codex-transcript-"));
  });
  teardown(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** Write a rollout transcript and read the plan turn out of it. */
  function readPlanTurn(records: unknown[], turnId: string): unknown {
    const transcript = path.join(dir, "rollout.jsonl");
    fs.writeFileSync(transcript, records.map((record) => JSON.stringify(record)).join("\n"));
    return readPlanTurnFrom(transcript, turnId);
  }

  const turnContext = (turnId: string, mode = "default"): unknown => ({
    type: "turn_context",
    payload: { turn_id: turnId, collaboration_mode: { mode } },
  });
  const assistantMessage = (content: string): unknown => ({
    type: "response_item",
    payload: { type: "message", role: "assistant", content },
  });

  test("does not reuse a stale Plan item for a later implementation Stop", () => {
    const stalePlan = {
      type: "event_msg",
      payload: { type: "item_completed", item: { type: "Plan", text: "stale plan" } },
    };

    assert.deepStrictEqual(
      readPlanTurn(
        [
          stalePlan,
          turnContext("implementation-turn"),
          assistantMessage("implementation complete"),
        ],
        "implementation-turn",
      ),
      { isPlanTurn: false },
    );
  });

  test("accepts an explicit proposed-plan wrapper inside the target replay turn", () => {
    assert.deepStrictEqual(
      readPlanTurn(
        [
          turnContext("plan-turn"),
          assistantMessage("<proposed_plan>one safe step</proposed_plan>"),
        ],
        "plan-turn",
      ),
      { isPlanTurn: true, planMarkdown: "one safe step" },
    );
  });

  test("does not treat a message that merely QUOTES a plan as a new plan proposal", () => {
    assert.deepStrictEqual(
      readPlanTurn(
        [
          turnContext("implementation-turn"),
          // An implementation turn recapping the agreed plan, which belongs at a review gate.
          assistantMessage(
            "As agreed: <proposed_plan>one safe step</proposed_plan> — implementation done.",
          ),
        ],
        "implementation-turn",
      ),
      { isPlanTurn: false },
    );
  });

  // turn_context is written at turn START, so a long transcript's tail read can miss it. The
  // task_complete path is keyed on turn_id directly and must still recover the plan.
  test("recovers a proposed plan from task_complete without a preceding turn_context", () => {
    assert.deepStrictEqual(
      readPlanTurn(
        [
          {
            type: "event_msg",
            payload: {
              turn_id: "plan-turn",
              type: "task_complete",
              last_agent_message: "<proposed_plan>one safe step</proposed_plan>",
            },
          },
        ],
        "plan-turn",
      ),
      { isPlanTurn: true, planMarkdown: "one safe step" },
    );
  });
});

suite("provider-replay: transparent proxy env", () => {
  test("points the standard proxy vars at MockServer and trusts its CA, sparing loopback", () => {
    const env = mockProxyEnv("http://127.0.0.1:9999", "/tmp/ca.pem");
    assert.strictEqual(env.HTTPS_PROXY, "http://127.0.0.1:9999");
    assert.strictEqual(env.https_proxy, "http://127.0.0.1:9999");
    assert.strictEqual(env.NODE_EXTRA_CA_CERTS, "/tmp/ca.pem");
    assert.strictEqual(env.SSL_CERT_FILE, "/tmp/ca.pem");
    assert.match(env.NO_PROXY ?? "", /127\.0\.0\.1/);
    // deliberately does NOT set a provider base URL — the harness keeps its real host + credentials
    assert.strictEqual(env.ANTHROPIC_BASE_URL, undefined);
  });

  test("resolves the proxy URL and CA for every E2E run", () => {
    const proxy = resolveMockProxy({
      PAIRETO_MOCK_URL: "http://127.0.0.1:9999",
      PAIRETO_MOCK_CA: "/tmp/ca.pem",
    });
    assert.strictEqual(proxy.url, "http://127.0.0.1:9999");
    assert.strictEqual(proxy.caPath, "/tmp/ca.pem");
  });

  test("requires the proxy URL and CA together", () => {
    assert.throws(
      () => resolveMockProxy({ PAIRETO_MOCK_URL: "http://127.0.0.1:9999" }),
      /PAIRETO_MOCK_CA/,
    );
    assert.throws(() => resolveMockProxy({ PAIRETO_MOCK_CA: "/tmp/ca.pem" }), /PAIRETO_MOCK_URL/);
  });
});

suite("provider-replay: normalizing proxy plan", () => {
  test("routes every driver through the shim and normalizes only replay requests", () => {
    for (const driver of E2E_DRIVERS) {
      assert.deepStrictEqual(normalizingProxyPlan("record", driver), {
        normalizeDriver: undefined,
        fatalMissRoutes: undefined,
      });
      const check = normalizingProxyPlan("check", driver);
      assert.strictEqual(check.normalizeDriver, driver);
      assert.ok(check.fatalMissRoutes?.length);
    }
  });

  test("a Kiro replay miss on model traffic ends the run, on either inference endpoint", () => {
    const routes = normalizingProxyPlan("check", "kiro").fatalMissRoutes ?? [];
    assert.ok(isFixtureRequest(routes, "/", "KiroRuntimeService.GenerateAssistantResponse"));
    assert.ok(isFixtureRequest(routes, "/v1/responses", undefined));
    assert.ok(!isFixtureRequest(routes, "/", "AmazonCodeWhispererService.GetProfile"));
    assert.ok(!isFixtureRequest(routes, "/", undefined));
  });
});

suite("provider-replay: SSE response detection", () => {
  test("accepts parameters, case differences, and array header values", () => {
    assert.strictEqual(isEventStreamContentType("text/event-stream; charset=utf-8"), true);
    assert.strictEqual(isEventStreamContentType("Text/Event-Stream"), true);
    assert.strictEqual(
      isEventStreamContentType(["application/json", "text/event-stream; charset=utf-8"]),
      true,
    );
    assert.strictEqual(isEventStreamContentType("application/json"), false);
  });
});

suite("provider-replay: compressed request bodies", () => {
  const body = Buffer.from('{"model":"gpt-5.6-luna"}', "utf8");

  test("an uncompressed body is passed through untouched", () => {
    assert.strictEqual(decodeRequestBody(body, undefined).toString("utf8"), body.toString("utf8"));
    assert.strictEqual(decodeRequestBody(body, "identity").toString("utf8"), body.toString("utf8"));
  });

  test("zstd is decoded, so Pi's compressed request has a match key a cassette can hold", () => {
    const compressed = zlib.zstdCompressSync(body);
    assert.notStrictEqual(compressed.toString("utf8"), body.toString("utf8"));
    assert.strictEqual(
      decodeRequestBody(compressed, "zstd").toString("utf8"),
      body.toString("utf8"),
    );
  });

  test("gzip, deflate and brotli are decoded too", () => {
    assert.strictEqual(
      decodeRequestBody(zlib.gzipSync(body), "gzip").toString("utf8"),
      body.toString("utf8"),
    );
    assert.strictEqual(
      decodeRequestBody(zlib.deflateSync(body), "deflate").toString("utf8"),
      body.toString("utf8"),
    );
    assert.strictEqual(
      decodeRequestBody(zlib.brotliCompressSync(body), "br").toString("utf8"),
      body.toString("utf8"),
    );
  });

  test("an unknown encoding fails loudly rather than recording an opaque body", () => {
    assert.throws(() => decodeRequestBody(body, "snappy"), /Content-Encoding/);
  });
});

suite("provider-replay: native MockServer launch", () => {
  test("redacts secrets from native container logs and recorded expectations", () => {
    const args = nativeMockServerDockerArgs(1080, "paireto-test");
    assert.ok(args.includes("MOCKSERVER_REDACT_SECRETS_IN_LOG=true"));
    assert.ok(args.includes("MOCKSERVER_REDACT_SECRETS_IN_RECORDED_EXPECTATIONS=true"));
  });
});

suite("provider-replay: MCP response parsing", () => {
  test("parses a raw JSON body", () => {
    const rpc = extractJsonRpc('{"result":{"content":[{"type":"text","text":"ok"}]}}');
    assert.strictEqual(rpc.result?.content?.[0]?.text, "ok");
  });

  test("parses the last data: frame of an SSE body", () => {
    const sse =
      'event: message\ndata: {"result":{"content":[{"type":"text","text":"from-sse"}]}}\n\n';
    const rpc = extractJsonRpc(sse);
    assert.strictEqual(rpc.result?.content?.[0]?.text, "from-sse");
  });

  test("surfaces a JSON-RPC error object", () => {
    const rpc = extractJsonRpc('{"error":{"code":-32601,"message":"nope"}}');
    assert.strictEqual(rpc.error?.message, "nope");
  });

  test("throws on an unparseable body", () => {
    assert.throws(() => extractJsonRpc("not json and no data lines"), /no parseable body/);
  });
});

// Kiro states the wall-clock date in its own system prompt, so a cassette recorded on one day would
// otherwise stop matching the next.
suite("provider-replay: Kiro wall-clock date", () => {
  const prompt = (date: string, day: string): string =>
    JSON.stringify({
      conversationState: {
        currentMessage: {
          userInputMessage: {
            content: `<current_date_and_time>\nDate: ${date}\nDay of Week: ${day}\n\nUse this carefully.`,
          },
        },
      },
    });

  test("a cassette still matches on a later day", () => {
    assert.strictEqual(
      normalizeKiroBody(prompt("August 15, 2026", "Saturday")),
      normalizeKiroBody(prompt("August 16, 2026", "Sunday")),
    );
  });

  test("the surrounding prompt is left intact", () => {
    assert.ok(
      normalizeKiroBody(prompt("August 15, 2026", "Saturday")).includes("Use this carefully"),
    );
  });
});

suite("provider-replay: Kiro session id", () => {
  const prompt = (sessionId: string): string =>
    JSON.stringify({
      input: [
        {
          role: "user",
          content: `## Session\n\nClient: Kiro CLI\nSession ID: ${sessionId}\n\nUse this carefully.`,
        },
      ],
    });

  test("a replay with a new session still matches the recording", () => {
    assert.strictEqual(
      normalizeKiroBody(prompt("sess_898da9b8-9591-414d-85df-26cf59f59ee0")),
      normalizeKiroBody(prompt("sess_beff1c70-2a32-45e0-9336-31e930094c95")),
    );
  });

  test("the surrounding prompt is left intact", () => {
    assert.ok(
      normalizeKiroBody(prompt("sess_898da9b8-9591-414d-85df-26cf59f59ee0")).includes(
        "Use this carefully",
      ),
    );
  });
});

suite("provider-replay: Kiro shell listings", () => {
  const listing = (command: string, paths: string[]): string =>
    JSON.stringify({
      input: [
        {
          type: "function_call",
          call_id: "tooluse_listing",
          name: "execute_bash",
          arguments: JSON.stringify({ command }),
        },
        {
          type: "function_call_output",
          call_id: "tooluse_listing",
          output: `Output:\n${paths.join("\n")}\n\n\nExit Code: 0`,
        },
      ],
    });

  test("a find listing matches in whatever order the filesystem walks it", () => {
    const command = "cd /tmp/paireto-e2e-kiro && find docs src -type f | head -20";
    assert.strictEqual(
      normalizeKiroBody(
        listing(command, ["docs/changelog.md", "src/auth/login.ts", "src/ui/button.ts"]),
      ),
      normalizeKiroBody(
        listing(command, ["docs/changelog.md", "src/ui/button.ts", "src/auth/login.ts"]),
      ),
    );
  });

  test("output of a command that is not a listing keeps its order", () => {
    const command = "cd /tmp/paireto-e2e-kiro && git diff --stat";
    assert.notStrictEqual(
      normalizeKiroBody(listing(command, ["src/auth/login.ts", "src/ui/button.ts"])),
      normalizeKiroBody(listing(command, ["src/ui/button.ts", "src/auth/login.ts"])),
    );
  });
});

// Kiro stamps its own build into every request, so pinning it would expire each cassette on the
// harness's next version bump in the Dockerfile.
suite("provider-replay: Kiro CLI version", () => {
  const body = (version: string): string =>
    JSON.stringify({
      origin: "KIRO_CLI",
      version,
      conversationState: { currentMessage: { userInputMessage: { content: "hello" } } },
    });

  test("a cassette survives a CLI upgrade", () => {
    assert.strictEqual(normalizeKiroBody(body("2.18.0")), normalizeKiroBody(body("2.18.1")));
  });

  test("a cassette survives the CLI no longer sending its version", () => {
    const withoutVersion = JSON.stringify({
      origin: "KIRO_CLI",
      conversationState: { currentMessage: { userInputMessage: { content: "hello" } } },
    });
    assert.strictEqual(normalizeKiroBody(body("2.21.2")), normalizeKiroBody(withoutVersion));
  });

  test("a session-title request matches whatever prompt the CLI writes for it", () => {
    const title = (prompt: string): string =>
      JSON.stringify({
        conversationState: {
          currentMessage: { userInputMessage: { content: prompt, origin: "KIRO_CLI" } },
          chatTriggerType: "MANUAL",
          conversationId: "conversation-a",
          history: [],
        },
        agentMode: "session-title",
      });
    assert.strictEqual(
      normalizeKiroBody(title("You write a short title for a coding assistant session.")),
      normalizeKiroBody(title("You generate a short, specific title for a session.")),
    );
    assert.notStrictEqual(
      normalizeKiroBody(title("same prompt")),
      normalizeKiroBody(title("same prompt").replace("session-title", "vibe")),
      "a conversation turn keeps its content in the key",
    );
  });

  test("a version that is not Kiro's own is left alone", () => {
    const other = JSON.stringify({ origin: "SOMETHING_ELSE", version: "2.18.0" });
    assert.ok(normalizeKiroBody(other).includes("2.18.0"));
  });
});
