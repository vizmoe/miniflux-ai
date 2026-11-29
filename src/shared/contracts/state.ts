import { z } from 'zod';
import { nonnegative, normalizeBaseUrl, safeId } from '../primitives.js';

const version = z.literal(1);

const baseUrl = z.string().refine((v) => {
  try {
    return normalizeBaseUrl(v) === v;
  } catch {
    return false;
  }
});

export const bindingSchema = z
  .object({ schema_version: version, base_url: baseUrl, user_id: safeId })
  .strict();
export type Binding = z.infer<typeof bindingSchema>;

export const cursorSchema = z
  .object({ schema_version: version, after_entry_id: nonnegative })
  .strict();

export interface BindingStore {
  binding(): Binding | undefined;
  bind(value: Binding, expected?: Binding): void;
}
