import type OpenAI from 'openai';
import type Anthropic from '@anthropic-ai/sdk';
import { HttpError } from '../errors.js';

export type ModelPart = { type: 'text'; text: string } | { type: 'image'; mime: 'image/png' | 'image/jpeg'; data: string };
export type ModelMessage = { role: 'system' | 'user' | 'assistant'; content: string | ModelPart[] };
export function messageText(message: ModelMessage): string {
  return typeof message.content === 'string' ? message.content : message.content.filter(part => part.type === 'text').map(part => part.text).join('\n');
}
export function validateModelMessages(messages: ModelMessage[]): void {
  let imageBytes = 0; let images = 0;
  for (const message of messages) {
    if (typeof message.content === 'string') continue;
    for (const part of message.content) {
      if (part.type !== 'image') continue;
      if (message.role !== 'user' || !['image/png', 'image/jpeg'].includes(part.mime) || !/^[A-Za-z0-9+/]+={0,2}$/.test(part.data)) throw new HttpError(400, 'invalid_model_image', '模型图片必须是用户消息中的 PNG/JPEG 数据');
      imageBytes += part.data.length * 3 / 4; images++;
    }
  }
  if (images > 4 || imageBytes > 16 * 1024 * 1024) throw new HttpError(413, 'model_image_limit', '每次最多发送 4 页、16 MB 图片');
}
export function chatMessages(messages: ModelMessage[]): OpenAI.Chat.Completions.ChatCompletionMessageParam[] {
  return messages.map(message => {
    if (message.role !== 'user') return { role: message.role, content: messageText(message) };
    return { role: 'user', content: typeof message.content === 'string' ? message.content : message.content.map(part => part.type === 'text' ? { type: 'text' as const, text: part.text } : { type: 'image_url' as const, image_url: { url: `data:${part.mime};base64,${part.data}` } }) };
  });
}
export function anthropicMessages(messages: ModelMessage[]): Anthropic.MessageParam[] {
  return messages.filter(message => message.role !== 'system').map(message => ({
    role: message.role as 'user' | 'assistant',
    content: typeof message.content === 'string' ? message.content : message.content.map(part => part.type === 'text' ? { type: 'text' as const, text: part.text } : { type: 'image' as const, source: { type: 'base64' as const, media_type: part.mime, data: part.data } }),
  }));
}
export function responseMessages(messages: ModelMessage[]): OpenAI.Responses.ResponseInput {
  return messages.map(message => ({ role: message.role, content: typeof message.content === 'string' ? message.content : message.content.map(part => part.type === 'text' ? { type: 'input_text' as const, text: part.text } : { type: 'input_image' as const, image_url: `data:${part.mime};base64,${part.data}`, detail: 'auto' as const }) }));
}
