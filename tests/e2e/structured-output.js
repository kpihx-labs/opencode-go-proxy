'use strict';
// End-to-end regression test for the structured tool output 400 (input/<i>/output).
//
// Runs INSIDE the deployed container, so the access token is read from the container
// environment (PROXY_AUTH_TOKEN) and is never read from a file nor printed.
// Usage (CI): docker exec -i cursor-go-proxy node - < tests/e2e/structured-output.js
//
// What it proves: a function_call_output whose `output` is a structured object no longer
// makes the upstream reject the whole request. Before the sanitizer the upstream answered
// 400 validation_error "input/6/output: must be string; ... must be array".
//
// Exit codes: 1 = the exact regression is back (or the endpoint is wrong), 0 = no regression.
// Unrelated upstream errors are reported but do not fail the pipeline (they are not this bug).

const base = process.env.E2E_BASE_URL || 'http://127.0.0.1:8787';
const token = process.env.PROXY_AUTH_TOKEN;
const model = process.env.E2E_MODEL || 'subq-savant-1.4-free';

if (!token) {
  console.error('E2E: PROXY_AUTH_TOKEN is missing from the container environment');
  process.exit(1);
}

// 5 valid items, then a tool call, then its structured result at index 6 (the index of the bug).
const input = [];
for (let i = 0; i < 5; i += 1) {
  input.push(i % 2
    ? { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: `ack ${i}` }] }
    : { type: 'message', role: 'user', content: [{ type: 'input_text', text: `step ${i}` }] });
}
input.push({ type: 'function_call', call_id: 'call_e2e', name: 'noop', arguments: '{}' });
input.push({ type: 'function_call_output', call_id: 'call_e2e', output: { structured: true, nested: { n: 1 } } });

const payload = { model, input, max_output_tokens: 16 };

(async () => {
  let res;
  try {
    res = await fetch(`${base}/v1/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify(payload),
    });
  } catch (e) {
    console.error(`E2E: request failed: ${e.message}`);
    process.exit(1);
  }
  const text = await res.text();
  const excerpt = text.slice(0, 400);
  if (/input\/6\/output/.test(text)) {
    console.error(`E2E: REGRESSION - upstream rejected input/6/output (HTTP ${res.status}): ${excerpt}`);
    process.exit(1);
  }
  if (res.status === 404) {
    console.error(`E2E: wrong endpoint, nothing was validated (HTTP 404): ${excerpt}`);
    process.exit(1);
  }
  if (res.status === 200) {
    console.log(`E2E: structured tool output accepted (HTTP 200): ${excerpt}`);
    return;
  }
  console.warn(`E2E: no input/6/output regression, but upstream answered HTTP ${res.status}: ${excerpt}`);
})();
