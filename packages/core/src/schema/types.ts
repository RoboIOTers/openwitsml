/**
 * Shape of the generated WITSML schema tables (tools/extract-witsml-schema.ps1).
 *
 * Type references are a generated class name, `enum:<Name>`, `wrap:<item>:<type>` (an array wrapper
 * element such as 1.3.1.1 `logData` → `data`), `any`, or a simple type
 * (`string`, `double`, `integer`, `boolean`, `dateTime`, `base64`).
 */
export interface SchemaTables {
  version: string;
  source: string;
  /** Singular object element → its plural container and class. */
  roots: Record<string, { plural: string; type: string }>;
  types: Record<string, SchemaType>;
  enums: Record<string, string[]>;
}

export interface SchemaType {
  /** Child elements in xs:sequence order: [name, typeRef, 1 when recurring]. `*` is xs:any. */
  e: Array<[string, string, number]>;
  /** Attributes: [name, typeRef]. */
  a?: Array<[string, string]>;
  /** Simple content type, for measures and other text-with-attribute elements. */
  text?: string;
}
