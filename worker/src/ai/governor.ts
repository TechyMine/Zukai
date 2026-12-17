import { AsyncLocalStorage } from 'node:async_hooks';
import { z } from 'zod';

const day = 86400000;
type Limits = {rpm:number; tpm:number; rpd:number};
type Event = {at:number; tokens:number; usd:number};
type State = {events:Event[]; date:number; daily:number; until:number; limits:Limits};
export const currentKey = new AsyncLocalStorage<string>();
export const apiKey = () => currentKey.getStore() ?? process.env.GEMINI_API_KEY ?? '';

export function retrySeconds(header: string|null, body:string, now=Date.now()) {
  const seconds = Number(header) || (Date.parse(header || '')-now)/1000 || 0;
  const delay = Number(body.match(/"retryDelay"\s*:\s*"([\d.]+)s"/)?.[1] || 0);
  return Math.max(60, seconds, delay) + (500+Math.floor(Math.random()*2001))/1000;
}

export class Governor {
  private states = new Map<string, State>();
  constructor(private keys:string[], private threshold=.8, private spend=10, private perMillion=6) {}

  private refresh(s:State, now:number) {
    s.events = s.events.filter(e=>e.at>now-600000);
    if (s.date !== Math.floor(now/day)) {
      s.daily=0;
      s.date=Math.floor(now/day);
    }
    const recent=s.events.filter(e=>e.at>now-60000);
    return {rpm:recent.length, tpm:recent.reduce((n,e)=>n+e.tokens,0),
      usd:s.events.reduce((n,e)=>n+e.usd,0)};
  }

  status(now=Date.now()) {
    return Array.from(this.states,([alias,s])=>{
      const {rpm,tpm,usd}=this.refresh(s,now);
      return {alias,rpmPercent:100*rpm/s.limits.rpm,tpmPercent:100*tpm/s.limits.tpm,
        dailyPercent:100*s.daily/s.limits.rpd,spendPercent:100*usd/this.spend,cooldownUntil:s.until>now?s.until:null};
    });
  }

  // No await between checking each window and charging the selected key.
  acquire(model:string, limits:Limits, tokens:number, now=Date.now()) {
    let wait=Infinity;
    let reason:'rpm'|'tpm'|'rpd'='rpm';
    const usd=tokens*this.perMillion/1e6;
    for(const [i,key] of this.keys.entries()) {
      const alias='key-'+(i+1)+'/'+model;
      const s:State=this.states.get(alias) ?? {events:[],daily:0,date:0,until:0,limits};
      s.limits=limits;
      this.states.set(alias,s);
      const usage=this.refresh(s,now);
      const daily=s.daily+1>limits.rpd*.95;
      const tpm=usage.tpm+tokens>limits.tpm*this.threshold;
      if(daily || tpm || usage.rpm+1>limits.rpm*this.threshold ||
          usage.usd+usd>this.spend*this.threshold || now<s.until) {
        const delay=Math.max(s.until-now,daily?day-now%day:60000);
        if(delay<wait) {
          wait=delay;
          reason=daily?'rpd':tpm?'tpm':'rpm';
        }
        continue;
      }
      const event={at:now,tokens,usd};
      s.events.push(event);
      s.daily++;
      return {allowed:true as const,key,alias,rotated:i>0,
        complete:(actual:number)=>{
          event.tokens=actual;
          event.usd=actual*this.perMillion/1e6;
        },
        cool:(until:number)=>{s.until=Math.max(until,s.until)}};
    }
    return {allowed:false as const,reason,seconds:wait/1000};
  }
}

let instance:Governor|undefined;
export function governor() {
  const env=process.env;
  const positive=z.coerce.number().positive().finite();
  return instance ??= new Governor(
    [...new Set((env.GEMINI_API_KEYS || env.GEMINI_API_KEY || '').split(',').map(k=>k.trim()).filter(Boolean))],
    positive.max(1).parse(env.SAFETY_THRESHOLD ?? .8),
    positive.parse(env.MAX_SPEND_PER_10_MIN_USD ?? 10),
    positive.parse(env.EST_USD_PER_MILLION_TOKENS ?? 6));
}
