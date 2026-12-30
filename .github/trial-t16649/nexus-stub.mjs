// The five calls of a sign-in, answered on this machine only: no account, no real service.
// Everything else gets 404, as from a Nexus that does not know the route.
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';

const user = { id: 'trial-user', email: 'trial@example.invalid' };
const credential = { credentialId: randomUUID(), profile: 'device', scopes: ['projects:read'] };
let device = null;
let token = '';
const server = createServer(async (request, response) => {
  let raw = '';
  for await (const chunk of request) raw += chunk;
  const { pathname } = new URL(request.url, 'http://127.0.0.1');
  const send = (status, body) => {
    console.log(request.method, pathname, status);
    response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  };
  const answer = (data) => send(200, { success: true, data, meta: { requestId: 'trial' } });
  switch (pathname) {
    case '/api/auth/device/code':
      return send(200, {
        device_code: 'trial',
        user_code: 'TRIAL-ONLY',
        verification_uri: `http://${request.headers.host}/device`,
        expires_in: 300,
        interval: 1,
      });
    case '/api/auth/device/token':
      return send(200, { access_token: 'trial-session', token_type: 'Bearer', expires_in: 300 });
    case '/api/auth/sign-out':
      return send(200, { success: true });
    case '/v1/whoami':
      return answer({
        user,
        organizations: [],
        credential: request.headers.authorization === `Bearer ${token}`
          ? { kind: 'device', ...credential }
          : { kind: 'session', scopes: [] },
        device,
      });
    case '/v1/devices/enroll': {
      const { deviceId, name } = JSON.parse(raw);
      device = { deviceId, name, state: 'active', profile: 'device' };
      token = `cnx_d1_${randomBytes(32).toString('base64url')}`;
      const createdAt = new Date().toISOString();
      return answer({ device, credential: { ...credential, token, createdAt }, created: true });
    }
    default:
      return send(404, {
        success: false,
        error: { code: 'E_NOT_FOUND', message: 'route not found', requestId: 'trial' },
      });
  }
});
server.listen(Number(process.argv[2]), '127.0.0.1', () => console.log('listening'));
