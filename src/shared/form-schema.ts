import { z } from 'zod';

/** Clinic-defined intake form (spec §4.1). Shared with the web app's renderer and builder. */
export const FORM_FIELD_TYPES = [
  'text',
  'textarea',
  'select',
  'checkbox',
  'date',
  'signature',
] as const;
export type FormFieldType = (typeof FORM_FIELD_TYPES)[number];

export const formFieldSchema = z
  .object({
    id: z
      .string()
      .min(1)
      .max(40)
      .regex(/^[a-z][a-z0-9_]*$/, 'Use lower-case letters, digits and underscores'),
    type: z.enum(FORM_FIELD_TYPES),
    label: z.string().trim().min(1).max(200),
    help: z.string().max(400).optional(),
    required: z.boolean().default(false),
    options: z.array(z.string().trim().min(1).max(100)).max(30).optional(),
  })
  .refine((f) => f.type !== 'select' || (f.options && f.options.length >= 2), {
    message: 'A select field needs at least two options',
    path: ['options'],
  });
export type FormField = z.infer<typeof formFieldSchema>;

export const formSchema = z
  .object({ fields: z.array(formFieldSchema).min(1).max(60) })
  .refine((s) => new Set(s.fields.map((f) => f.id)).size === s.fields.length, {
    message: 'Field ids must be unique',
    path: ['fields'],
  });
export type FormSchema = z.infer<typeof formSchema>;

/** Answers: string for text/textarea/select/date, boolean for checkbox; signatures are uploaded separately. */
export type FormAnswers = Record<string, string | boolean>;

/** Validates answers against a form; returns per-field messages (empty when valid). */
export function validateAnswers(
  schema: FormSchema,
  answers: FormAnswers,
  opts: { hasSignature: boolean },
): Record<string, string> {
  const errors: Record<string, string> = {};
  const known = new Set(schema.fields.map((f) => f.id));
  for (const key of Object.keys(answers)) {
    if (!known.has(key)) errors[key] = 'Unknown field';
  }
  for (const field of schema.fields) {
    const value = answers[field.id];
    if (field.type === 'signature') {
      if (field.required && !opts.hasSignature) errors[field.id] = 'Signature required';
      continue;
    }
    if (value === undefined || value === '') {
      if (field.required) errors[field.id] = 'Required';
      continue;
    }
    switch (field.type) {
      case 'checkbox':
        if (typeof value !== 'boolean') errors[field.id] = 'Must be true or false';
        else if (field.required && value !== true) errors[field.id] = 'Required';
        break;
      case 'select':
        if (typeof value !== 'string' || !field.options?.includes(value))
          errors[field.id] = 'Pick one of the options';
        break;
      case 'date':
        if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value))
          errors[field.id] = 'Use YYYY-MM-DD';
        break;
      default:
        if (typeof value !== 'string') errors[field.id] = 'Must be text';
        else if (value.length > (field.type === 'textarea' ? 4000 : 400))
          errors[field.id] = 'Too long';
    }
  }
  return errors;
}
