/** Request queries may contain recovery tokens or private search text. */
export function requestLog(input: {method?:string;url?:string;id?:string}): {method:string;url:string;request_id?:string} {
  return {method:input.method ?? '',url:(input.url ?? '').split(/[?#]/,1)[0] ?? '',...(input.id ? {request_id:input.id} : {})};
}
