// Adaptador para ALB: NO modifica index.mjs.
// El ALB espera statusDescription como "<codigo> <frase>" (ej. "200 OK").
import { handler as original } from './index.mjs';

const FRASES = { 200: 'OK', 404: 'Not Found' };

export const handler = async (event, context) => {
  const res = await original(event, context);
  const frase = FRASES[res.statusCode] ?? 'Unknown';
  return { ...res, statusDescription: `${res.statusCode} ${frase}` };
};
