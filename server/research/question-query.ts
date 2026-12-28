import { tokenize } from './text.js';
import { HttpError } from '../errors.js';

// Versioned with LEXICAL_VERSION. English stemming/stop words use PostgreSQL's
// bundled english dictionary; these are Chinese question/function words only.
const stopWords = new Set(['如何','怎么','怎样','为什么','什么','哪些','哪个','是否','请','解释','说明','介绍','一下','有关','关于','之间','区别','的','了','是','在','和','与','或','及','中','对','有','这','这些','这个','那','我们','它','吗','呢','怎样才能']);
export function questionTerms(query: string): string[] {
  const terms = [...new Set(tokenize(query).filter(term => !stopWords.has(term)))];
  if (terms.length > 64) throw new HttpError(400, 'query_terms_limit', '问题检索最多包含 64 个不同词项，请缩短检索问题');
  return terms;
}
