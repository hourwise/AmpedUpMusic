import type { APIRoute } from 'astro';
import { canRecordRefunds, getRefundRecording } from '@/services/index.ts';
import { fail, fromError, json, operatorFrom, readJson } from '../../gigs/_respond.ts';

export const POST: APIRoute = async ({ params, locals, request }) => {
  const operator = operatorFrom(locals);
  if (!operator || !canRecordRefunds(operator.email)) return fail(403, 'forbidden');
  if (!params.orderId) return fail(404, 'order-not-found');
  const body = await readJson(request);
  if (body?.confirmedExternally !== true || typeof body.evidenceReference !== 'string' ||
      typeof body.amountInPence !== 'number') {
    return fail(400, 'confirmed-refund-required');
  }
  try {
    const record = getRefundRecording();
    return json({ ok: true, ...await record(params.orderId, {
      evidenceReference: body.evidenceReference,
      amountInPence: body.amountInPence,
    }, operator.email) });
  } catch (error) {
    return fromError(error);
  }
};
