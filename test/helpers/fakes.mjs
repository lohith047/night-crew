// Fake exec: records every call and answers from a handler (cmd, args) => result.
export function fakeExec(handler = () => ({ code: 0, stdout: "", stderr: "" })) {
  const calls = [];
  const exec = async (cmd, args, opts = {}) => {
    calls.push({ cmd, args, opts });
    return { code: 0, stdout: "", stderr: "", ...(await handler(cmd, args, opts)) };
  };
  exec.calls = calls;
  return exec;
}

// Fake fetch: routes by URL pathname to a handler returning { status, body }.
export function fakeFetch(routes) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    const u = new URL(url);
    calls.push({ url: u, init });
    const route = routes[u.pathname];
    if (!route) return { ok: false, status: 404, json: async () => ({}) };
    const { status = 200, body = {}, throws } = await route(u, init);
    if (throws) throw throws;
    return { ok: status >= 200 && status < 300, status, json: async () => body };
  };
  fetch.calls = calls;
  return fetch;
}
