import assert from 'node:assert/strict';
import { test } from 'node:test';
import { staffAuthorization, startTestApp } from './support.js';

test('Porównanie punktów ogranicza dane do wypożyczalni zalogowanego właściciela', async (t) => {
  const app = await startTestApp(t, {
    demoOwners: [{ username: 'other-owner', password: 'owner-shops-other', partnerId: 'other-partner' }],
  });
  const owner = { Authorization: staffAuthorization };
  const credentials = (username, password) => ({
    Authorization: 'Basic ' + Buffer.from(username + ':' + password).toString('base64'),
  });
  const otherOwner = credentials('other-owner', 'owner-shops-other');
  const employee = credentials('mechanik', 'owner-shops-employee');
  const post = (path, body, headers) => app.request(path, { method: 'POST', body, headers });
  const other = await post('/api/staff/shops', { name: 'Punkt innej wypożyczalni' }, otherOwner);
  assert.equal(other.status, 201);
  assert.equal((await post('/api/staff/members', { username: 'mechanik', password: 'owner-shops-employee' }, owner)).status, 201);
  assert.equal((await post('/api/staff/members/mechanik/assignments', { shopId: 'warszawa-demo', canRefund: false }, owner)).status, 200);

  const load = (headers) => app.request('/api/staff/owner-shops', { headers });
  assert.equal((await load()).status, 401);
  assert.equal((await load(employee)).status, 403);
  const ownShops = await load(owner);
  assert.equal(ownShops.status, 200);
  assert.deepEqual(ownShops.body.shops.map(({ id }) => id), ['warszawa-demo']);
  const otherShops = await load(otherOwner);
  assert.equal(otherShops.status, 200);
  assert.deepEqual(otherShops.body.shops.map(({ id }) => id), [other.body.id]);
});
