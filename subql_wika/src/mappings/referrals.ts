import type { SubstrateEvent } from '@subql/types';
import { u8aToString } from '@polkadot/util';
import { HostAuthorization, ReferralPayment, HostKeyState } from '../types';
const text = (v: any) => v.toString();
const exact = (v: any) => BigInt(v.toString());
const page = (v: any) => u8aToString(v.toU8a(true));
export async function indexReferralEvent(event: SubstrateEvent): Promise<void> {
  const method = event.event.method;
  const d = event.event.data as any;
  const block = event.block.block.header.number.toNumber(), idx = event.idx;
  if (method === 'OwnershipPeriodClosed') {
    const state=await HostKeyState.get(page(d[0]));
    if(state){for(const id of JSON.parse(state.authorizationIds)){const prior=await HostAuthorization.get(id);if(prior){prior.active=false;prior.revokedBlock=block;await prior.save();}}state.authorizationIds='[]';await state.save();}
  } else if (method === 'HostAuthorized') {
    const id = text(d[4]);
    if (await HostAuthorization.get(id)) return;
    // Replacement of a key is a new generation, including same-key reauthorization.
    const state = await HostKeyState.get(page(d[0])) ?? HostKeyState.create({id:page(d[0]),authorizationIds:'[]'});
    const ids: string[] = JSON.parse(state.authorizationIds), keep: string[] = [];
    if(ids.length>4)throw new Error('Invalid bounded host key projection.');
    for (const priorId of ids) {
      const prior=await HostAuthorization.get(priorId);
      if(!prior)throw new Error('Missing authorization generation.');
      if(prior.period !== exact(d[1]) || prior.publicKey === text(d[3])) {prior.active=false;prior.revokedBlock=block;await prior.save();}
      else keep.push(priorId);
    }
    keep.push(id);if(keep.length>4)throw new Error('Host key limit exceeded.');
    state.authorizationIds=JSON.stringify(keep);await state.save();
    await HostAuthorization.create({id,source:page(d[0]),period:exact(d[1]),owner:text(d[2]),publicKey:text(d[3]),authorizationId:exact(d[4]),active:true,authorizedBlock:block}).save();
  } else if (method === 'HostRevoked') {
    const prior = await HostAuthorization.get(text(d[4]));
    if (!prior) throw new Error('Missing host authorization; replay from activation.');
    prior.active=false;prior.revokedBlock=block;await prior.save();
    const state=await HostKeyState.get(prior.source);
    if(state){state.authorizationIds=JSON.stringify(JSON.parse(state.authorizationIds).filter((id:string)=>id!==prior.id));await state.save();}
  } else if (method === 'ReferralPaid') {
    const id=`${block}/${idx}`;
    if(await ReferralPayment.get(id))return;
    if(Number(text(d[0]))!==1)throw new Error('Unsupported referral event version.');
    if(!event.block.timestamp)throw new Error('Referral receipt requires chain time.');
    await ReferralPayment.create({id,version:1,payer:text(d[1]),target:page(d[2]),source:page(d[3]),sourcePeriod:exact(d[4]),
      authorizationId:exact(d[5]),requestId:text(d[6]),recipient:text(d[7]),amount:exact(d[8]),count:Number(text(d[9])),
      termsVersion:Number(text(d[10])),termsHash:text(d[11]),blockNum:block,blockHash:event.block.block.header.hash.toHex(),
      extrinsicIndex:(event.event as any).phase?.asApplyExtrinsic?.toNumber?.() ?? (event as any).extrinsic?.idx ?? -1,
      eventIndex:idx,chainTime:event.block.timestamp}).save();
  } else { throw new Error(`Unreviewed referral event ${method}; update the projection and runtime contract.`); }
}
