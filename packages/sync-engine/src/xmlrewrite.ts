import { ENTITY_OPTIONS, serverManagedPaths } from '@openwitsml/core';
import { XMLBuilder, XMLParser } from 'fast-xml-parser';

/**
 * Order-preserving rewrite of a WITSML object document fetched with returnElements=all, so a well or
 * wellbore can be re-created on the town store with new uids/names. WITSML schemas are xs:sequence —
 * element order is significant — hence preserveOrder rather than the object parser used elsewhere.
 */
type Node = Record<string, unknown>;

const parser = new XMLParser({
  preserveOrder: true,
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: true,
  processEntities: ENTITY_OPTIONS,
});

const builder = new XMLBuilder({
  preserveOrder: true,
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  suppressEmptyNode: true,
  format: false,
});

export interface IdentityChanges {
  uidWell?: string;
  uidWellbore?: string;
  uid?: string;
  nameWell?: string;
  nameWellbore?: string;
  name?: string;
}

function tagOf(n: Node): string | undefined {
  return Object.keys(n).find((k) => k !== ':@');
}

function setText(kids: Node[], tag: string, value: string | undefined): void {
  if (value === undefined) return;
  const node = kids.find((k) => tagOf(k) === tag);
  if (node) node[tag] = [{ '#text': value }];
}

function removePaths(kids: Node[], paths: string[]): void {
  for (const path of paths) {
    const [head, ...rest] = path.split('/');
    for (let i = kids.length - 1; i >= 0; i--) {
      const k = kids[i];
      if (tagOf(k) !== head) continue;
      if (rest.length === 0) kids.splice(i, 1);
      else removePaths((k[head] as Node[]) ?? [], [rest.join('/')]);
    }
  }
}

export function rewriteObjectDocument(xml: string, type: string, changes: IdentityChanges, strip: string[] = serverManagedPaths(type)): string {
  const doc = parser.parse(xml) as Node[];
  const root = doc.find((n) => {
    const t = tagOf(n);
    return t !== undefined && !t.startsWith('?');
  });
  if (!root) throw new Error('Empty WITSML document');
  const rootTag = tagOf(root) as string;
  const objects = (root[rootTag] as Node[]).filter((n) => tagOf(n) === type);
  if (objects.length === 0) throw new Error(`Document has no <${type}> element`);

  for (const obj of objects) {
    const attrs = ((obj[':@'] as Record<string, string> | undefined) ?? {}) as Record<string, string>;
    obj[':@'] = attrs;
    if (changes.uid !== undefined) attrs['@_uid'] = changes.uid;
    if (changes.uidWell !== undefined && type !== 'well') attrs['@_uidWell'] = changes.uidWell;
    if (changes.uidWellbore !== undefined && type !== 'well' && type !== 'wellbore') attrs['@_uidWellbore'] = changes.uidWellbore;
    const kids = obj[type] as Node[];
    setText(kids, 'name', changes.name);
    setText(kids, 'nameWell', changes.nameWell);
    setText(kids, 'nameWellbore', changes.nameWellbore);
    removePaths(kids, strip);
  }
  return builder.build([root]) as string;
}
