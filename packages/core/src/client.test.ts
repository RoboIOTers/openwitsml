import { describe, expect, it } from 'vitest';
import { WitsmlClient } from './client.js';
import { HttpError, TransportError, WitsmlError } from './errors.js';
import type { SoapTransport, TransportRequest } from './soap.js';

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const envelope = (op: string, inner: string) =>
  `<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body><${op}Response xmlns="http://www.witsml.org/message/120">${inner}</${op}Response></soap:Body></soap:Envelope>`;

const CAPS = `<capServers xmlns="http://www.witsml.org/api/141" version="1.4.1.1"><capServer apiVers="1.4.1"><name>FakeStore</name><schemaVersion>1.3.1.1,1.4.1.1</schemaVersion><function name="WMLS_GetFromStore"><dataObject>well</dataObject></function></capServer></capServers>`;
const WELLS = `<wells xmlns="http://www.witsml.org/schemas/1series" version="1.4.1.1"><well uid="W1"><name>Noor-01</name></well></wells>`;

/** A fake store that answers by SOAPAction and records every request. */
function fakeStore(overrides: Partial<Record<string, (req: TransportRequest) => { status?: number; body: string }>> = {}) {
  const requests: TransportRequest[] = [];
  const transport: SoapTransport = async (req) => {
    requests.push(req);
    const op = req.headers.SOAPAction.replace(/"/g, '').split('Store.')[1];
    const custom = overrides[op];
    if (custom) {
      const r = custom(req);
      return { status: r.status ?? 200, body: r.body, headers: {} };
    }
    switch (op) {
      case 'WMLS_GetVersion':
        return { status: 200, headers: {}, body: envelope(op, '<WMLS_GetVersionResult>1.3.1.1,1.4.1.1</WMLS_GetVersionResult>') };
      case 'WMLS_GetCap':
        return { status: 200, headers: {}, body: envelope(op, `<Result>1</Result><CapabilitiesOut>${esc(CAPS)}</CapabilitiesOut><SuppMsgOut/>`) };
      case 'WMLS_GetFromStore':
        return { status: 200, headers: {}, body: envelope(op, `<Result>1</Result><XMLout>${esc(WELLS)}</XMLout><SuppMsgOut/>`) };
      case 'WMLS_GetBaseMsg':
        return { status: 200, headers: {}, body: envelope(op, '<WMLS_GetBaseMsgResult>The input template must conform to the appropriate derived schema.</WMLS_GetBaseMsgResult>') };
      default:
        return { status: 500, headers: {}, body: 'nope' };
    }
  };
  return { transport, requests };
}

describe('WitsmlClient', () => {
  it('negotiates the newest version and loads capabilities', async () => {
    const store = fakeStore();
    const client = new WitsmlClient({ url: 'http://rig/witsml/store.asmx', username: 'u', password: 'p', transport: store.transport });
    const info = await client.connect();
    expect(info.versions).toEqual(['1.3.1.1', '1.4.1.1']);
    expect(info.version).toBe('1.4.1.1');
    expect(info.capabilities.name).toBe('FakeStore');
    expect(store.requests[0].headers.Authorization).toBe(`Basic ${Buffer.from('u:p').toString('base64')}`);
    expect(store.requests[0].headers.SOAPAction).toBe('"http://www.witsml.org/action/120/Store.WMLS_GetVersion"');
    expect(store.requests[1].body).toContain('<OptionsIn xsi:type="xsd:string">dataVersion=1.4.1.1</OptionsIn>');
  });

  it('honours a preferred version the server supports', async () => {
    const store = fakeStore();
    const client = new WitsmlClient({ url: 'http://rig', version: '1.3.1.1', transport: store.transport });
    expect((await client.connect()).version).toBe('1.3.1.1');
  });

  it('auto-connects and parses typed results', async () => {
    const store = fakeStore();
    const client = new WitsmlClient({ url: 'http://rig', transport: store.transport, defaultOptionsIn: { compressionMethod: 'gzip' } });
    const wells = await client.getWells({ activeOnly: true });
    expect(wells).toEqual([expect.objectContaining({ uid: 'W1', name: 'Noor-01' })]);
    const getFromStore = store.requests.find((r) => r.headers.SOAPAction.includes('GetFromStore'));
    expect(getFromStore?.body).toContain('<WMLtypeIn xsi:type="xsd:string">well</WMLtypeIn>');
    expect(getFromStore?.body).toContain('&lt;statusWell&gt;active&lt;/statusWell&gt;');
    expect(getFromStore?.body).toContain('<OptionsIn xsi:type="xsd:string">compressionMethod=gzip</OptionsIn>');
  });

  it('raises WitsmlError with the store code and explains it via GetBaseMsg', async () => {
    const store = fakeStore({
      WMLS_GetFromStore: () => ({ body: envelope('WMLS_GetFromStore', '<Result>-401</Result><XMLout/><SuppMsgOut>bad template</SuppMsgOut>') }),
    });
    const client = new WitsmlClient({ url: 'http://rig', version: '1.4.1.1', transport: store.transport });
    await client.connect();
    const err = await client.getWells().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WitsmlError);
    expect((err as WitsmlError).code).toBe(-401);
    expect((err as WitsmlError).suppMsg).toBe('bad template');
    expect(await client.explain(-401)).toContain('derived schema');
  });

  it('does not throw when asked to pass errors through', async () => {
    const store = fakeStore({
      WMLS_GetFromStore: () => ({ body: envelope('WMLS_GetFromStore', '<Result>-433</Result><XMLout/><SuppMsgOut/>') }),
    });
    const client = new WitsmlClient({ url: 'http://rig', version: '1.4.1.1', transport: store.transport });
    const r = await client.getFromStore('well', '<wells/>', undefined, { throwOnError: false });
    expect(r.result).toBe(-433);
  });

  it('surfaces a dead link from GetVersion without trying GetCap', async () => {
    let calls = 0;
    const client = new WitsmlClient({
      url: 'http://rig',
      transport: async (req) => {
        calls++;
        throw new TransportError(`Could not reach ${req.url}`);
      },
    });
    await expect(client.connect()).rejects.toBeInstanceOf(TransportError);
    expect(calls).toBe(1);
  });

  it('falls back to GetCap when GetVersion answers with a SOAP fault', async () => {
    const store = fakeStore({
      WMLS_GetVersion: () => ({
        status: 500,
        body: `<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body><soap:Fault><faultcode>soap:Client</faultcode><faultstring>Unknown operation</faultstring></soap:Fault></soap:Body></soap:Envelope>`,
      }),
    });
    const client = new WitsmlClient({ url: 'http://rig', transport: store.transport });
    const info = await client.connect();
    expect(info.version).toBe('1.4.1.1');
    expect(info.versions).toEqual(['1.3.1.1', '1.4.1.1']); // recovered from capServers/schemaVersion
  });

  it('maps HTTP 401 to HttpError', async () => {
    const store = fakeStore({ WMLS_GetVersion: () => ({ status: 401, body: 'Unauthorized' }) });
    const client = new WitsmlClient({ url: 'http://rig', transport: store.transport });
    await expect(client.connect()).rejects.toBeInstanceOf(HttpError);
  });

  it('reports every call through onCall', async () => {
    const store = fakeStore();
    const calls: string[] = [];
    const client = new WitsmlClient({ url: 'http://rig', transport: store.transport, onCall: (c) => calls.push(`${c.operation}:${c.response?.result ?? 'err'}`) });
    await client.connect();
    expect(calls).toEqual(['WMLS_GetVersion:1', 'WMLS_GetCap:1']);
  });
  it('lists wellbores with a simpler request when the store fails on the full one, and remembers it', async () => {
    const WBS = '<wellbores xmlns="http://www.witsml.org/schemas/1series" version="1.4.1.1"><wellbore uidWell="W1" uid="B1"><nameWell>Noor-01</nameWell><name>Main bore</name></wellbore></wellbores>';
    const store = fakeStore({
      WMLS_GetFromStore: (req) =>
        req.body.includes('statusWellbore')
          ? { body: envelope('WMLS_GetFromStore', '<Result>-1</Result><XMLout/><SuppMsgOut>Internal Server Error, correlation id 1234</SuppMsgOut>') }
          : { body: envelope('WMLS_GetFromStore', `<Result>1</Result><XMLout>${esc(WBS)}</XMLout><SuppMsgOut/>`) },
    });
    const client = new WitsmlClient({ url: 'http://rig', version: '1.4.1.1', transport: store.transport });
    expect(await client.getWellbores({ uidWell: 'W1' })).toMatchObject([{ uid: 'B1', uidWell: 'W1', name: 'Main bore' }]);
    const after = store.requests.length;
    await client.getWellbores({ uidWell: 'W1' });
    expect(store.requests.length - after).toBe(1); // straight to the request that worked
  });

  it('reports the first error when no wellbore request works', async () => {
    const store = fakeStore({
      WMLS_GetFromStore: () => ({ body: envelope('WMLS_GetFromStore', '<Result>-1</Result><XMLout/><SuppMsgOut>Internal Server Error</SuppMsgOut>') }),
    });
    const client = new WitsmlClient({ url: 'http://rig', version: '1.4.1.1', transport: store.transport });
    await expect(client.getWellbores({ uidWell: 'W1' })).rejects.toBeInstanceOf(WitsmlError);
  });
  it('lists logs by identity when the store returns nothing for the limits listing', async () => {
    const LOGS = '<logs xmlns="http://www.witsml.org/schemas/1series" version="1.4.1.1"><log uidWell="W1" uidWellbore="B1" uid="L1"><nameWell>Noor-01</nameWell><nameWellbore>Main</nameWellbore><name>Surface time</name></log></logs>';
    const EMPTY = '<logs xmlns="http://www.witsml.org/schemas/1series" version="1.4.1.1"/>';
    const store = fakeStore({
      WMLS_GetFromStore: (req) => ({ body: envelope('WMLS_GetFromStore', `<Result>1</Result><XMLout>${esc(req.body.includes('id-only') ? LOGS : EMPTY)}</XMLout><SuppMsgOut/>`) }),
    });
    const client = new WitsmlClient({ url: 'http://rig', version: '1.4.1.1', transport: store.transport });
    expect(await client.getLogLimits({ uidWell: 'W1', uidWellbore: 'B1' })).toMatchObject([{ uid: 'L1', name: 'Surface time', curves: [] }]);
    const after = store.requests.length;
    await client.getLogLimits({ uidWell: 'W1', uidWellbore: 'B1' });
    expect(store.requests.length - after).toBe(1);
    // One log by uid: empty means absent, with no second request.
    const before = store.requests.length;
    expect(await client.getLogLimits({ uidWell: 'W1', uidWellbore: 'B1', uid: 'NOPE' })).toEqual([]);
    expect(store.requests.length - before).toBe(1);
  });
  it('reads a log the plain 1.4.1.1 way when the store fails on the spelled-out templates', async () => {
    const HEADER = '<logs xmlns="http://www.witsml.org/schemas/1series" version="1.4.1.1"><log uidWell="W1" uidWellbore="B1" uid="L1"><name>Surface time</name><indexType>date time</indexType><startDateTimeIndex>2026-10-24T08:00:00Z</startDateTimeIndex><endDateTimeIndex>2026-10-24T09:00:00Z</endDateTimeIndex><indexCurve>TIME</indexCurve><logCurveInfo uid="TIME"><mnemonic>TIME</mnemonic><unit>s</unit></logCurveInfo><logCurveInfo uid="HKLD"><mnemonic>HKLD</mnemonic><unit>kN</unit></logCurveInfo></log></logs>';
    const DATA = '<logs xmlns="http://www.witsml.org/schemas/1series" version="1.4.1.1"><log uidWell="W1" uidWellbore="B1" uid="L1"><logData><mnemonicList>TIME,HKLD</mnemonicList><unitList>s,kN</unitList><data>2026-10-24T08:00:00Z,900</data></logData></log></logs>';
    const EMPTY = '<logs xmlns="http://www.witsml.org/schemas/1series" version="1.4.1.1"/>';
    const fail = { body: envelope('WMLS_GetFromStore', '<Result>-1</Result><XMLout/><SuppMsgOut>Internal Server Error, correlation id 1</SuppMsgOut>') };
    const ok = (xml: string) => ({ body: envelope('WMLS_GetFromStore', `<Result>1</Result><XMLout>${esc(xml)}</XMLout><SuppMsgOut/>`) });
    const store = fakeStore({
      WMLS_GetFromStore: (req) => (req.body.includes('header-only') ? ok(HEADER) : req.body.includes('data-only') ? ok(DATA) : req.body.includes('id-only') ? ok(EMPTY) : fail),
    });
    const client = new WitsmlClient({ url: 'http://rig', version: '1.4.1.1', transport: store.transport });
    // A wellbore with no logs: every spelled-out listing is refused, the identity listing answers "none".
    expect(await client.getLogLimits({ uidWell: 'W1', uidWellbore: 'B0' })).toEqual([]);
    const [header] = await client.getLogHeaders({ uidWell: 'W1', uidWellbore: 'B1', uid: 'L1' });
    expect(header.curves.map((c) => c.mnemonic)).toEqual(['TIME', 'HKLD']);
    const [limits] = await client.getLogLimits({ uidWell: 'W1', uidWellbore: 'B1', uid: 'L1', includeCurveInfo: false });
    expect(limits.endDateTimeIndex).toBe('2026-10-24T09:00:00Z');
    const before = store.requests.length;
    const data = await client.getLogData({ uidWell: 'W1', uidWellbore: 'B1', uid: 'L1', indexType: 'date time', startDateTimeIndex: '2026-10-24T08:00:00Z' });
    expect(data.log?.data[0].rows).toEqual([['2026-10-24T08:00:00Z', '900']]);
    expect(store.requests.length - before).toBe(1); // straight to the plain form once it is known to work
    expect(store.requests[store.requests.length - 1].body).toContain('startDateTimeIndex');
  });
});
