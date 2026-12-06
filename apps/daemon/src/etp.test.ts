import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Etp12Store, isoToEtp12Time } from '@openwitsml/etp';
import { createServer } from 'node:http';
import { StateDb } from '@openwitsml/state';
import { buildApp } from './app.js';
import { etp12Uri, etpUri, type LiveRow } from './etp.js';
import { openSecretBox } from './secrets.js';

describe('etpUri', () => {
  it('builds WITSML 1.4.1.1 and 1.3.1.1 log URIs for ETP 1.1', () => {
    expect(etpUri('W-1', 'B-1', 'TIME-1')).toBe('eml://witsml14/well(W-1)/wellbore(B-1)/log(TIME-1)');
    expect(etpUri('W', 'B', 'L', '1.3.1.1')).toBe('eml://witsml13/well(W)/wellbore(B)/log(L)');
  });

  it('builds the same logs as ETP 1.2 URIs', () => {
    expect(etp12Uri('W-1', 'B-1', 'TIME-1')).toBe('eml:///witsml14.well(W-1)/witsml14.wellbore(B-1)/witsml14.log(TIME-1)');
    expect(etp12Uri('W', 'B', 'L', '1.3.1.1')).toBe('eml:///witsml13.well(W)/witsml13.wellbore(B)/witsml13.log(L)');
  });
});

describe('EtpHub with an ETP 1.2 store', () => {
  const store = new Etp12Store({ credentials: { username: 'rig', password: 'pw' } });
  const t0 = isoToEtp12Time('2026-10-25T08:00:00Z');
  const logUri = etp12Uri('W-1', 'B-1', 'TIME-1');
  let ropId = 0;
  let wobId = 0;
  let url = '';
  let built: Awaited<ReturnType<typeof buildApp>>;
  let connectionId = '';

  beforeAll(async () => {
    store.addObject({ uri: 'eml:///witsml14.well(W-1)', name: 'Noor-01' });
    store.addObject({ uri: 'eml:///witsml14.well(W-1)/witsml14.wellbore(B-1)', name: 'WB1', parent: 'eml:///witsml14.well(W-1)' });
    store.addObject({ uri: logUri, name: 'TIME-1', parent: 'eml:///witsml14.well(W-1)/witsml14.wellbore(B-1)', data: `<logs xmlns="http://www.witsml.org/schemas/1series" version="1.4.1.1"><log uidWell="W-1" uidWellbore="B-1" uid="TIME-1"><nameWell>Noor-01</nameWell><name>TIME-1</name><indexType>date time</indexType><indexCurve>TIME</indexCurve><logCurveInfo uid="ROP"><mnemonic>ROP</mnemonic><unit>m/h</unit></logCurveInfo></log></logs>` });
    store.addObject({
      uri: 'eml:///witsml21.ChannelSet(33333333-3333-4333-8333-333333333333)',
      name: 'TIME-SIM',
      data: `<ChannelSet xmlns="http://www.energistics.org/energyml/data/witsmlv2" xmlns:eml="http://www.energistics.org/energyml/data/commonv2" uuid="33333333-3333-4333-8333-333333333333" schemaVersion="2.1"><eml:Citation><eml:Title>TIME-SIM</eml:Title></eml:Citation><Index><IndexKind>date time</IndexKind><Uom>s</Uom><Direction>increasing</Direction><Mnemonic>TIME</Mnemonic></Index><Channel uuid="44444444-4444-4444-8444-444444444441" schemaVersion="2.1"><eml:Citation><eml:Title>ROP</eml:Title></eml:Citation><Mnemonic>ROP</Mnemonic><DataKind>double</DataKind><Uom>m/h</Uom><IsActive>true</IsActive></Channel></ChannelSet>`,
    });
    ropId = store.addChannel({ id: 0, uri: `${logUri}/witsml14.logCurveInfo(ROP)`, name: 'ROP', uom: 'm/h', parent: logUri, data: [{ index: t0, value: 12.5 }] });
    wobId = store.addChannel({ id: 0, uri: `${logUri}/witsml14.logCurveInfo(WOB)`, name: 'WOB', uom: 'kN', parent: logUri, data: [{ index: t0, value: 40 }] });
    const port = await store.listen(0);
    url = `ws://127.0.0.1:${port}/etp`;
    const dir = mkdtempSync(join(tmpdir(), 'owml-etp-'));
    built = await buildApp({ dataDir: dir, state: new StateDb(':memory:'), secrets: openSecretBox(join(dir, 'secret.key'), { protection: 'file' }), logger: false });
    const r = await built.app.inject({ method: 'POST', url: '/connections', headers: { 'content-type': 'application/json' }, payload: JSON.stringify({ name: 'Sim', url: 'http://127.0.0.1:1/store', username: 'rig', password: 'pw', etpUrl: url }) });
    expect(r.statusCode).toBe(201);
    connectionId = JSON.parse(r.body).id;
  });

  afterAll(async () => {
    await built.etp.shutdown();
    await built.app.close();
    await store.close();
  });

  it('refuses an unknown ETP version on a connection', async () => {
    const r = await built.app.inject({ method: 'PUT', url: `/connections/${connectionId}`, headers: { 'content-type': 'application/json' }, payload: JSON.stringify({ etpVersion: '2.0' }) });
    expect(r.statusCode).toBe(400);
  });

  it('picks ETP 1.2 from the well-known document and reports the session', async () => {
    const r = await built.app.inject({ method: 'POST', url: `/connections/${connectionId}/etp/test` });
    expect(r.statusCode).toBe(200);
    const body = JSON.parse(r.body);
    expect(body.version).toBe('1.2');
    expect(body.advertised).toEqual(['etp12.energistics.org']);
    expect(body.session).toMatchObject({ version: '1.2', compression: 'gzip', applicationName: 'OpenWITSML ETP 1.2 simulator' });
    expect(body.session.protocols.map((p: { name: string }) => p.name)).toContain('ChannelSubscribe');
    expect(body.capabilities.supportedCompression).toEqual(['gzip']);
  });

  it('follows a WITSML 1.4 log over 1.2: layout from channel metadata, rows rebuilt by index', async () => {
    const rows: LiveRow[] = [];
    const { meta, stop } = await built.etp.follow(connectionId, { uidWell: 'W-1', uidWellbore: 'B-1', uid: 'TIME-1' }, (r) => rows.push(...r));
    expect(meta).toEqual({ indexMnemonic: 'TIME', indexType: 'Time', indexUom: 'us', channels: [{ mnemonic: 'ROP', uom: 'm/h' }, { mnemonic: 'WOB', uom: 'kN' }] });
    store.append([{ channelId: ropId, index: t0 + 1_000_000, value: 13 }, { channelId: wobId, index: t0 + 1_000_000, value: 41 }, { channelId: ropId, index: t0 + 2_000_000, value: 14 }]);
    const end = Date.now() + 3000;
    while (rows.length < 2 && Date.now() < end) await new Promise((r) => setTimeout(r, 5));
    expect(rows).toEqual([
      { index: '2026-10-25T08:00:01.000Z', values: { ROP: 13, WOB: 41 } },
      { index: '2026-10-25T08:00:02.000Z', values: { ROP: 14 } },
    ]);
    stop();
  });

  it('lists resources and fetches objects over 1.2, parsing WITSML 2.1 and 1.4 documents alike', async () => {
    const top = await built.app.inject({ method: 'GET', url: `/connections/${connectionId}/etp/resources?uri=eml:///&count=1` });
    expect(top.statusCode).toBe(200);
    const resources = JSON.parse(top.body) as Array<{ uri: string; name: string; dataObjectType?: string; targetCount: number | null }>;
    expect(resources.map((r) => r.dataObjectType).sort()).toEqual(['witsml14.well', 'witsml21.ChannelSet']);
    expect(resources.find((r) => r.name === 'Noor-01')?.targetCount).toBe(1);
    expect((await built.app.inject({ method: 'GET', url: `/connections/${connectionId}/etp/resources?scope=sideways` })).statusCode).toBe(400);
    expect((await built.app.inject({ method: 'GET', url: `/connections/${connectionId}/etp/objects` })).statusCode).toBe(400);

    const csUri = 'eml:///witsml21.ChannelSet(33333333-3333-4333-8333-333333333333)';
    const r = await built.app.inject({ method: 'GET', url: `/connections/${connectionId}/etp/objects?uri=${encodeURIComponent(csUri)}&uri=${encodeURIComponent(logUri)}&uri=${encodeURIComponent('eml:///witsml14.well(NOPE)')}&xml=1` });
    expect(r.statusCode, r.body).toBe(200);
    const body = JSON.parse(r.body) as { objects: Array<Record<string, unknown>>; errors: Record<string, { code: number }> };
    expect(body.objects).toHaveLength(2);
    expect(body.objects[0]).toMatchObject({ uri: csUri, family: 'witsml21', dataObjectType: 'witsml21.ChannelSet' });
    expect(body.objects[0].parsed).toMatchObject({ type: 'ChannelSet', title: 'TIME-SIM', indexes: [{ kind: 'date time', mnemonic: 'TIME' }], channels: [{ mnemonic: 'ROP', uom: 'm/h', isActive: true }] });
    expect((body.objects[0].parsed as Record<string, unknown>).raw).toBeUndefined();
    expect(String(body.objects[0].xml)).toContain('<ChannelSet');
    expect(body.objects[1]).toMatchObject({ uri: logUri, family: 'witsml14' });
    expect(body.objects[1].parsed).toMatchObject({ uid: 'TIME-1', name: 'TIME-1', indexType: 'date time', curves: [{ mnemonic: 'ROP', unit: 'm/h' }] });
    expect(body.errors['eml:///witsml14.well(NOPE)']).toMatchObject({ code: 11 });
  });

  it('writes rows into a 1.4 log over ChannelDataLoad through the hub row writer', async () => {
    const writer = await built.etp.rowWriter(connectionId);
    expect(writer).toBeDefined();
    const open = await writer!.open({ uidWell: 'W-1', uidWellbore: 'B-1', uid: 'TIME-1' }, ['TIME', 'ROP', 'WOB'], 'TIME', 'date time');
    expect(open.url).toBe(url);
    const sent = await open.write([{ mnemonics: ['TIME', 'ROP', 'WOB'], units: ['', 'm/h', 'kN'], rows: [['2026-10-25T08:00:10.000Z', '20', ''], ['2026-10-25T08:00:11.000Z', '21', '45']] }]);
    expect(sent).toBe(3); // the empty WOB is a null and is not sent
    const end = Date.now() + 3000;
    while ((store.channels.get(wobId)?.data.some((d) => d.value === 45) ?? false) === false && Date.now() < end) await new Promise((r) => setTimeout(r, 5));
    expect(store.channels.get(ropId)?.data.map((d) => d.value)).toEqual(expect.arrayContaining([20, 21]));
    expect(await open.endIndex()).toBe('2026-10-25T08:00:11.000Z');
    await open.close();
    await expect(writer!.open({ uidWell: 'W-1', uidWellbore: 'B-1', uid: 'TIME-1' }, ['TIME', 'ROP'], 'DEPTH', 'measured depth')).resolves.toBeDefined();
  });

  it('two followers arriving at once share one subscription, and a failed one leaves nothing behind', async () => {
    const ref = { uidWell: 'W-1', uidWellbore: 'B-1', uid: 'TIME-1' };
    const [a, b] = await Promise.all([built.etp.follow(connectionId, ref, () => undefined), built.etp.follow(connectionId, ref, () => undefined)]);
    expect(a.meta).toBe(b.meta);
    a.stop();
    // The second follower is still served: a third joins the same subscription.
    const c = await built.etp.follow(connectionId, ref, () => undefined);
    expect(c.meta).toBe(b.meta);
    b.stop();
    c.stop();
    const missing = { uidWell: 'W-1', uidWellbore: 'B-1', uid: 'NOPE' };
    await expect(built.etp.follow(connectionId, missing, () => undefined)).rejects.toThrow();
    await expect(built.etp.follow(connectionId, missing, () => undefined)).rejects.toThrow();
  });

  it('refuses to leave a connection with neither a WITSML nor an ETP URL', async () => {
    const made = await built.app.inject({ method: 'POST', url: '/connections', headers: { 'content-type': 'application/json' }, payload: JSON.stringify({ name: 'ETP only', etpUrl: url }) });
    expect(made.statusCode, made.body).toBe(201);
    const id = JSON.parse(made.body).id as string;
    const cleared = await built.app.inject({ method: 'PUT', url: `/connections/${id}`, headers: { 'content-type': 'application/json' }, payload: JSON.stringify({ etpUrl: '' }) });
    expect(cleared.statusCode).toBe(400);
    expect((await built.app.inject({ method: 'GET', url: `/connections/${id}/wells` })).statusCode).toBe(400);
    await built.app.inject({ method: 'DELETE', url: `/connections/${id}` });
  });

  it('streams a log named by its ETP URI (how a 2.x channel set is followed)', async () => {
    const r = await built.app.inject({ method: 'GET', url: `/connections/${connectionId}/etp/log?uri=${encodeURIComponent(logUri)}`, payloadAsStream: true });
    expect(r.statusCode).toBe(200);
    const reader = r.stream();
    let text = '';
    reader.on('data', (chunk: Buffer) => (text += chunk.toString('utf8')));
    const end = Date.now() + 1500;
    while (!text.includes('event: meta') && Date.now() < end) await new Promise((res) => setTimeout(res, 5));
    expect(text).toContain('"indexMnemonic":"TIME"');
    reader.destroy();
    expect((await built.app.inject({ method: 'GET', url: `/connections/${connectionId}/etp/log` })).statusCode).toBe(400);
  });

  it('streams the same log as server-sent events', async () => {
    const r = await built.app.inject({ method: 'GET', url: `/connections/${connectionId}/etp/log?uidWell=W-1&uidWellbore=B-1&uid=TIME-1`, payloadAsStream: true });
    expect(r.statusCode).toBe(200);
    expect(r.headers['content-type']).toContain('text/event-stream');
    const reader = r.stream();
    let text = '';
    const got = new Promise<void>((resolve) => {
      reader.on('data', (chunk: Buffer) => {
        text += chunk.toString('utf8');
        if (text.includes('event: rows')) resolve();
      });
    });
    const end = Date.now() + 1500;
    while (!text.includes('event: meta') && Date.now() < end) await new Promise((res) => setTimeout(res, 5));
    store.append([{ channelId: wobId, index: t0 + 3_000_000, value: 42 }]);
    await Promise.race([got, new Promise((res) => setTimeout(res, 3000))]);
    expect(text).toContain('event: meta');
    expect(text).toContain('"WOB":42');
    reader.destroy();
  });
});

describe('EtpHub with OAuth 2.0 client credentials', () => {
  const TOKEN = 'at-7f3e';
  let issued = 0;
  const tokenEndpoint = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const [id, secret] = Buffer.from((req.headers.authorization ?? '').replace(/^Basic /, ''), 'base64').toString('utf8').split(':');
      res.setHeader('content-type', 'application/json');
      if (new URLSearchParams(raw).get('grant_type') !== 'client_credentials' || id !== 'openwitsml-rig' || secret !== 'cs-1') {
        res.statusCode = 401;
        return res.end(JSON.stringify({ error: 'invalid_client', error_description: 'unknown client or bad secret' }));
      }
      issued++;
      res.end(JSON.stringify({ access_token: TOKEN, token_type: 'Bearer', expires_in: 600 }));
    });
  });
  const store = new Etp12Store({ bearerTokens: [TOKEN] });
  let built: Awaited<ReturnType<typeof buildApp>>;
  let connectionId = '';
  let dir = '';

  beforeAll(async () => {
    store.addObject({ uri: 'eml:///witsml14.well(W-2)', name: 'W-2' });
    const port = await store.listen(0);
    await new Promise<void>((r) => tokenEndpoint.listen(0, '127.0.0.1', r));
    const tokenUrl = `http://127.0.0.1:${(tokenEndpoint.address() as { port: number }).port}/oauth2/token`;
    dir = mkdtempSync(join(tmpdir(), 'owml-etp-oauth-'));
    built = await buildApp({ dataDir: dir, state: StateDb.open(dir), secrets: openSecretBox(join(dir, 'secret.key'), { protection: 'file' }), logger: false });
    const r = await built.app.inject({
      method: 'POST',
      url: '/connections',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ name: 'Cloud', url: 'http://127.0.0.1:1/store', etpUrl: `ws://127.0.0.1:${port}/etp`, etpAuth: 'oauth2', etpTokenUrl: tokenUrl, etpClientId: 'openwitsml-rig', etpSecret: 'cs-1', etpScope: 'etp' }),
    });
    expect(r.statusCode).toBe(201);
    connectionId = JSON.parse(r.body).id;
  });

  afterAll(async () => {
    await built.etp.shutdown();
    await built.app.close();
    await store.close();
    await new Promise<void>((r) => tokenEndpoint.close(() => r()));
  });

  it('never returns the client secret and seals it at rest', async () => {
    const list = JSON.parse((await built.app.inject({ method: 'GET', url: '/connections' })).body) as Array<Record<string, unknown>>;
    expect(list[0]).toMatchObject({ etpAuth: 'oauth2', etpClientId: 'openwitsml-rig', hasEtpSecret: true, hasPassword: false });
    expect(list[0].etpSecret).toBeUndefined();
    expect(JSON.stringify(list)).not.toContain('cs-1');
    expect(JSON.stringify(built.state.records('connection'))).not.toContain('cs-1');
  });

  it('refuses an incomplete OAuth 2.0 profile', async () => {
    const r = await built.app.inject({ method: 'POST', url: '/connections', headers: { 'content-type': 'application/json' }, payload: JSON.stringify({ name: 'x', url: 'http://127.0.0.1:1/store', etpUrl: 'ws://127.0.0.1:1/etp', etpAuth: 'oauth2', etpClientId: 'id' }) });
    expect(r.statusCode).toBe(400);
    const r2 = await built.app.inject({ method: 'PUT', url: `/connections/${connectionId}`, headers: { 'content-type': 'application/json' }, payload: JSON.stringify({ etpTokenUrl: 'ftp://x' }) });
    expect(r2.statusCode).toBe(400);
  });

  it('fetches a token, opens the ETP 1.2 session with it and reuses the token for the probe', async () => {
    const r = await built.app.inject({ method: 'POST', url: `/connections/${connectionId}/etp/test` });
    expect(r.statusCode, r.body).toBe(200);
    const body = JSON.parse(r.body);
    expect(body.version).toBe('1.2');
    expect(body.session.applicationName).toBeTruthy();
    expect(issued).toBe(1);
  });

  it("reports the token endpoint's refusal in the operator's terms", async () => {
    const put = await built.app.inject({ method: 'PUT', url: `/connections/${connectionId}`, headers: { 'content-type': 'application/json' }, payload: JSON.stringify({ etpSecret: 'wrong' }) });
    expect(put.statusCode).toBe(200);
    const r = await built.app.inject({ method: 'POST', url: `/connections/${connectionId}/etp/test` });
    expect(r.statusCode).toBe(502);
    expect(JSON.parse(r.body).error).toMatchObject({ kind: 'oauth2', status: 401, code: 'invalid_client' });
    expect(JSON.parse(r.body).error.message).toContain('unknown client or bad secret');
  });
});
