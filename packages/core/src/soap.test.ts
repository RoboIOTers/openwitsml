import { describe, expect, it } from 'vitest';
import { SoapFaultError } from './errors.js';
import { buildEnvelope, liftXmlOut, parseEnvelope, soapAction } from './soap.js';
import { createParser, obj, text } from './xml.js';

const SOAP = 'http://schemas.xmlsoap.org/soap/envelope/';
const wrap = (inner: string) =>
  `<?xml version="1.0" encoding="utf-8"?><soap:Envelope xmlns:soap="${SOAP}"><soap:Body>${inner}</soap:Body></soap:Envelope>`;

describe('buildEnvelope', () => {
  it('emits RPC/encoded with a qualified wrapper and UNQUALIFIED, typed parts, in WSDL order', () => {
    const env = buildEnvelope('WMLS_GetFromStore', [
      ['WMLtypeIn', 'log'],
      ['QueryIn', '<logs version="1.4.1.1"/>'],
      ['OptionsIn', 'returnElements=all'],
      ['CapabilitiesIn', ''],
    ]);
    expect(env).toContain('<soap:Body soap:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">');
    expect(env).toContain('<q1:WMLS_GetFromStore xmlns:q1="http://www.witsml.org/message/120">');
    expect(env).not.toContain('xmlns="http://www.witsml.org/message/120"'); // default ns would null every part
    expect(env).toContain('<QueryIn xsi:type="xsd:string">&lt;logs version=&quot;1.4.1.1&quot;/&gt;</QueryIn>');
    expect(env.indexOf('<WMLtypeIn')).toBeLessThan(env.indexOf('<QueryIn'));
    expect(env.indexOf('<QueryIn')).toBeLessThan(env.indexOf('<OptionsIn'));
    expect(env).toContain('<CapabilitiesIn xsi:type="xsd:string"></CapabilitiesIn>');
  });

  it('types ReturnValueIn as xsd:short', () => {
    expect(buildEnvelope('WMLS_GetBaseMsg', [['ReturnValueIn', -401]])).toContain('<ReturnValueIn xsi:type="xsd:short">-401</ReturnValueIn>');
  });

  it('derives the SOAPAction URI', () => {
    expect(soapAction('WMLS_GetCap')).toBe('http://www.witsml.org/action/120/Store.WMLS_GetCap');
  });
});

describe('parseEnvelope', () => {
  it('reads Result / XMLout / SuppMsgOut and decodes entities', () => {
    const r = parseEnvelope(
      'WMLS_GetFromStore',
      wrap(
        '<WMLS_GetFromStoreResponse xmlns="http://www.witsml.org/message/120">' +
          '<Result>1</Result><XMLout>&lt;wells version="1.4.1.1"/&gt;</XMLout><SuppMsgOut></SuppMsgOut>' +
          '</WMLS_GetFromStoreResponse>',
      ),
    );
    expect(r.result).toBe(1);
    expect(r.xmlOut).toBe('<wells version="1.4.1.1"/>');
    expect(r.suppMsgOut).toBe('');
  });

  it('keeps negative results and the supplemental message', () => {
    const r = parseEnvelope(
      'WMLS_AddToStore',
      wrap('<WMLS_AddToStoreResponse xmlns="http://www.witsml.org/message/120"><Result>-405</Result><SuppMsgOut>uid exists</SuppMsgOut></WMLS_AddToStoreResponse>'),
    );
    expect(r.result).toBe(-405);
    expect(r.suppMsgOut).toBe('uid exists');
  });

  it('reads an RPC/encoded response as sent by PDS WITSMLstudio Store', () => {
    const body =
      '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema">' +
      '<q1:WMLS_GetVersionResponse xmlns:q1="http://www.witsml.org/message/120"><Result xsi:type="xsd:string">1.3.1.1,1.4.1.1</Result></q1:WMLS_GetVersionResponse></s:Body></s:Envelope>';
    expect(parseEnvelope('WMLS_GetVersion', body).value).toBe('1.3.1.1,1.4.1.1');

    const store =
      '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema">' +
      '<q1:WMLS_GetFromStoreResponse xmlns:q1="http://www.witsml.org/message/120"><Result xsi:type="xsd:short">-408</Result><XMLout xsi:type="xsd:string"></XMLout><SuppMsgOut xsi:type="xsd:string">A non-empty value must be defined for the input template.</SuppMsgOut></q1:WMLS_GetFromStoreResponse></s:Body></s:Envelope>';
    const r = parseEnvelope('WMLS_GetFromStore', store);
    expect(r.result).toBe(-408);
    expect(r.xmlOut).toBe('');
    expect(r.suppMsgOut).toContain('non-empty');
  });

  it('reads document/literal (.NET asmx) scalar results too', () => {
    const v = parseEnvelope('WMLS_GetVersion', wrap('<WMLS_GetVersionResponse xmlns="http://www.witsml.org/message/120"><WMLS_GetVersionResult>1.3.1.1,1.4.1.1</WMLS_GetVersionResult></WMLS_GetVersionResponse>'));
    expect(v.value).toBe('1.3.1.1,1.4.1.1');
    const m = parseEnvelope('WMLS_GetBaseMsg', wrap('<WMLS_GetBaseMsgResponse xmlns="http://www.witsml.org/message/120"><WMLS_GetBaseMsgResult>Function completed successfully</WMLS_GetBaseMsgResult></WMLS_GetBaseMsgResponse>'));
    expect(m.value).toBe('Function completed successfully');
  });

  it('turns a SOAP Fault into SoapFaultError', () => {
    const body = wrap('<soap:Fault><faultcode>soap:Server</faultcode><faultstring>Server was unable to process request.</faultstring></soap:Fault>');
    expect(() => parseEnvelope('WMLS_GetFromStore', body, 500)).toThrowError(SoapFaultError);
    try {
      parseEnvelope('WMLS_GetFromStore', body, 500);
    } catch (e) {
      expect((e as Error).message).toContain('unable to process');
      // Namespace prefixes are stripped from element names, never from text values.
      expect((e as SoapFaultError).faultCode).toBe('soap:Server');
    }
  });

  it('rejects HTML / non-envelope bodies', () => {
    expect(() => parseEnvelope('WMLS_GetVersion', '<html><body>login</body></html>')).toThrowError(SoapFaultError);
  });
});

describe('liftXmlOut (fast XMLout path)', () => {
  const bodyWith = (xmlOutTag: string) => wrap(`<WMLS_GetFromStoreResponse xmlns="http://www.witsml.org/message/120"><Result>1</Result>${xmlOutTag}<SuppMsgOut>ok</SuppMsgOut></WMLS_GetFromStoreResponse>`);

  it('decodes entities and character references exactly once, keeps unknown ones, and trims', () => {
    const r = parseEnvelope('WMLS_GetFromStore', bodyWith('<XMLout>\n  &lt;logs&gt;&lt;data&gt;1,2&lt;/data&gt;&#xD;\n&lt;a x=&quot;&amp;amp;&quot; y=&apos;&foo;&apos;/&gt;&#65;&lt;/logs&gt;  </XMLout>'));
    expect(r.xmlOut).toBe('<logs><data>1,2</data>\r\n<a x="&amp;" y=\'&foo;\'/>A</logs>');
    expect(r.suppMsgOut).toBe('ok');
    expect(r.result).toBe(1);
  });

  it('handles a prefixed, typed XMLout, a self-closing one and a CDATA one', () => {
    const pds = '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body><q1:WMLS_GetFromStoreResponse xmlns:q1="http://www.witsml.org/message/120"><Result>1</Result><q1:XMLout xsi:type="xsd:string" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">&lt;wells/&gt;</q1:XMLout></q1:WMLS_GetFromStoreResponse></s:Body></s:Envelope>';
    expect(parseEnvelope('WMLS_GetFromStore', pds).xmlOut).toBe('<wells/>');
    expect(parseEnvelope('WMLS_GetFromStore', bodyWith('<XMLout xsi:type="xsd:string" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"/>')).xmlOut).toBe('');
    expect(parseEnvelope('WMLS_GetFromStore', bodyWith('<XMLout><![CDATA[<wells version="1.4.1.1"/>]]></XMLout>')).xmlOut).toBe('<wells version="1.4.1.1"/>');
  });

  it('gives the same answer as the tree parser on a long PDS-style reply, and much faster', () => {
    const rows = Array.from({ length: 5000 }, (_, i) => `&lt;data&gt;2026-10-01T00:00:${String(i % 60).padStart(2, '0')}Z,${i},${(i / 7).toFixed(3)}&lt;/data&gt;&#xD;\n`).join('');
    const body = bodyWith(`<XMLout>&lt;logs version="1.4.1.1"&gt;&lt;log uid="L"&gt;&lt;logData&gt;${rows}&lt;/logData&gt;&lt;/log&gt;&lt;/logs&gt;</XMLout>`);
    const fast = parseEnvelope('WMLS_GetFromStore', body);
    // The tree parser's answer for the same text — except that fast-xml-parser leaves numeric character
    // references such as &#xD; undecoded, and the XML specification says they are decoded like &lt;.
    const tree = obj(obj(obj(createParser().parse(body)).Envelope).Body);
    expect(fast.xmlOut).toBe(text(obj(tree.WMLS_GetFromStoreResponse).XMLout)?.replace(/&#xD;/g, '\r'));
    expect(fast.xmlOut).toContain('<data>2026-10-01T00:00:59Z,59,8.429</data>\r\n');
    expect(liftXmlOut(body).xmlOut).toBe(fast.xmlOut);
  });

  it('leaves faults and unusual shapes to the tree parser', () => {
    expect(() => parseEnvelope('WMLS_GetFromStore', wrap('<soap:Fault><faultcode>soap:Server</faultcode><faultstring>boom &lt;XMLout&gt;</faultstring></soap:Fault>'))).toThrow(SoapFaultError);
    expect(liftXmlOut('<a><XMLout>unterminated')).toEqual({ envelope: '<a><XMLout>unterminated' });
  });
});
