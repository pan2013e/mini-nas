import { test } from "node:test";
import assert from "node:assert/strict";
import { DesktopLogin } from "../app/desktop-login.mjs";
function handshake(scheme, success = true) {
  const login = new DesktopLogin();
  login.server(Buffer.from("RFB 003.889\n"));
  login.client(Buffer.from("RFB 003.008\n"));
  login.server(Buffer.from([2, 30, 2]));
  login.client(Buffer.from([scheme]));
  const challenge =
    scheme === 30
      ? Buffer.concat([Buffer.from([0, 2, 0, 128]), Buffer.alloc(256)])
      : Buffer.alloc(16);
  for (const v of challenge) login.server(Buffer.from([v]));
  login.client(Buffer.alloc(128));
  assert.equal(login.authenticated, false);
  login.server(Buffer.from([0, 0, 0, success ? 0 : 1]));
  assert.equal(login.authenticated, false);
  login.server(Buffer.from([10, 0, 5, 160, 32]));
  return login;
}
test("Mac desktop approval reuse requires a successful RFB result and initialized screen", () => {
  for (const scheme of [30, 2]) {
    assert.ok(handshake(scheme).authenticated);
    assert.equal(handshake(scheme, false).authenticated, false);
  }
  assert.equal(handshake(1).authenticated, false);
  assert.equal(handshake(99).authenticated, false);
});
