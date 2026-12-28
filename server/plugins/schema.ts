// Deliberately small JSON Schema vocabulary. Neither regular expressions nor
// schema compilers, remote references or dynamic code run on package input.
type RecordValue = Record<string,unknown>;
function object(value:unknown):value is RecordValue {
  return value!==null && typeof value==='object' && !Array.isArray(value);
}
const common = ['type','description','title','$schema','enum','default'];
const keywords:Record<string,string[]> = {
  object:['properties','required','additionalProperties'],array:['items','minItems','maxItems'],
  string:['minLength','maxLength'],number:['minimum','maximum'],integer:['minimum','maximum'],boolean:[],null:[],
};
const unsafe = (key:string) => ['__proto__','constructor','prototype'].includes(key);

// The MCP input vocabulary is unchanged. Only nested outputs may pair
// one ordinary type with null. Never replace the pinned schema with a copy.
function baseType(type:unknown):unknown {
  if (!Array.isArray(type)) return type;
  if (type.length!==2 || (type[0]==='null')===(type[1]==='null')) return;
  return type[0]==='null' ? type[1] : type[0];
}

function supported(schema:unknown,depth:number,output:boolean):schema is RecordValue {
  if (!object(schema) || depth>8) return false;
  const type = output && depth>0 ? baseType(schema.type) : schema.type;
  if (typeof type!=='string' || !Object.hasOwn(keywords,type)) return false;
  if (!depth && (type!=='object' || Buffer.byteLength(JSON.stringify(schema))>32768)) return false;
  if (Object.keys(schema).some(k => !common.includes(k) && !keywords[type].includes(k))) return false;
  if (['title','description','$schema'].some(k => k in schema && typeof schema[k]!=='string')) return false;
  if ('enum' in schema && (!Array.isArray(schema.enum) || !schema.enum.length || schema.enum.some(item=>item!==null && typeof item==='object'))) return false;
  for (const k of ['minItems','maxItems','minLength','maxLength']) {
    if (k in schema && (!Number.isSafeInteger(schema[k]) || Number(schema[k])<0)) return false;
  }
  if (['minimum','maximum'].some(k => k in schema && !Number.isFinite(schema[k]))) return false;
  if (type==='array') return supported(schema.items,depth+1,output);
  if (type!=='object') return true;
  const fields = schema.properties ?? {};
  if (!object(fields) || ('additionalProperties' in schema && typeof schema.additionalProperties!=='boolean')) return false;
  if ('required' in schema && (!Array.isArray(schema.required) || schema.required.some(k=>typeof k!=='string'||!Object.hasOwn(fields,k)))) return false;
  return Object.entries(fields).every(([k,v])=>!unsafe(k) && supported(v,depth+1,output));
}

export function supportedSchema(schema:unknown):schema is RecordValue {
  return supported(schema,0,false);
}

export function supportedOutputSchema(schema:unknown):schema is RecordValue {
  return supported(schema,0,true);
}

function matches(schema:RecordValue, data:unknown):boolean {
  if (Array.isArray(schema.enum) && !schema.enum.includes(data)) return false;
  // An enum still applies to null. Required properties must be present even
  // when their value may be null.
  if (Array.isArray(schema.type) && data===null) return true;
  const type = baseType(schema.type);
  switch(type) {
    case 'object': {
      if (!object(data)) return false;
      const fields = (schema.properties ?? {}) as Record<string,RecordValue>;
      if (Array.isArray(schema.required) && schema.required.some(k => !Object.hasOwn(data,k))) return false;
      return Object.entries(data).every(([key,v]) => !unsafe(key) &&
        (Object.hasOwn(fields,key) ? matches(fields[key],v) : schema.additionalProperties!==false));
    }
    case 'array': return Array.isArray(data) && data.length>=Number(schema.minItems ?? 0) &&
      data.length<=Number(schema.maxItems ?? Infinity) && data.every(v => matches(schema.items as RecordValue,v));
    case 'string': return typeof data==='string' && [...data].length>=Number(schema.minLength ?? 0) && [...data].length<=Number(schema.maxLength ?? Infinity);
    case 'boolean': return typeof data==='boolean';
    case 'null': return data===null;
    case 'number': case 'integer': return typeof data==='number' && Number.isFinite(data) &&
      (type==='number'||Number.isSafeInteger(data)) && data>=Number(schema.minimum ?? -Infinity) && data<=Number(schema.maximum ?? Infinity);
    default: return false;
  }
}
export function schemaMatches(schema:RecordValue,data:unknown):boolean {
  return supportedSchema(schema) && matches(schema,data);
}

// Open objects such as Learn's extensionData may contain nested records
// outside the declared fields. Apply the same 64-container ceiling as the
// finite SSE parser, even when the peer provides no output schema.
function safeOutput(value:unknown,depth=0):boolean {
  if (Array.isArray(value)) return depth<64 && value.every(v => safeOutput(v,depth+1));
  if (!object(value)) return true;
  return depth<64 && Object.keys(value).every(k => !unsafe(k) && safeOutput(value[k],depth+1));
}

export function outputSchemaMatches(schema:RecordValue|undefined,data:unknown):boolean {
  return (schema===undefined || supportedOutputSchema(schema) && matches(schema,data)) && safeOutput(data);
}
