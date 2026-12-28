import { HttpError } from './errors.js';

export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new HttpError(400, 'INVALID_BODY', 'Expected a JSON object');
  return value as Record<string, unknown>;
}
export function text(value: unknown, field: string, maximum = 200, optional = false): string {
  if (optional && value === undefined) return '';
  if (typeof value !== 'string' || value.length > maximum || (!optional && !value.trim())) throw new HttpError(400, 'INVALID_FIELD', `Invalid ${field}`);
  return optional ? value : value.trim();
}
export function uuid(value: unknown, field = 'id'): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) throw new HttpError(400, 'INVALID_ID', `Invalid ${field}`);
  return value;
}
// Compare an embedded value to a previously validated or database UUID.
// Keep original request spelling for saved payloads and idempotency digests.
export function matchesUuid(value: unknown, id: string): boolean {
  return typeof value === 'string' && value.toLowerCase() === id.toLowerCase();
}
export function version(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new HttpError(400, 'VERSION_REQUIRED', 'A nonnegative version number is required');
  return value;
}
export function oneOf<T extends string>(value: unknown, allowed: readonly T[], field: string): T {
  if (typeof value !== 'string' || !allowed.includes(value as T)) throw new HttpError(400, 'INVALID_FIELD', `Invalid ${field}`);
  return value as T;
}
export function locator(value: unknown): Record<string, unknown> {
  const result = object(value);
  if (JSON.stringify(result).length > 64_000) throw new HttpError(400, 'INVALID_LOCATOR', 'Locator is too large');
  return result;
}

export function documentMetadata(value:unknown,previous:{authors:string[];year:number|null;tags:string[]}={authors:[],year:null,tags:[]}):{authors:string[];year:number|null;tags:string[]}{
  const input=object(value);
  if(Object.keys(input).some((key)=>!['authors','year','tags'].includes(key))) throw new HttpError(400,'INVALID_METADATA','Supported metadata fields are authors, year and tags');
  const stringList=(value:unknown,field:string,maxLength:number):string[]=>{
    if(!Array.isArray(value)||value.length>50) throw new HttpError(400,'INVALID_METADATA',`${field} must be an array of at most 50 strings`);
    const strings=value.map((item)=>text(item,field,maxLength));
    return strings.filter((item,index)=>strings.findIndex((other)=>other.toLocaleLowerCase()===item.toLocaleLowerCase())===index);
  };
  const year=input.year===undefined?previous.year:input.year;
  if(year!==null&&(typeof year!=='number'||!Number.isInteger(year)||year<1||year>9999)) throw new HttpError(400,'INVALID_YEAR','Year must be null or an integer between 1 and 9999');
  return {authors:input.authors===undefined?previous.authors:stringList(input.authors,'authors',200),year,tags:input.tags===undefined?previous.tags:stringList(input.tags,'tags',80)};
}
