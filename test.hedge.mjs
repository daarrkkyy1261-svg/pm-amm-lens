import { putWeights, callWeights, idealPut, idealCall, stripPayoff, impliedDensity } from './src/hedge.js';
import assert from 'assert';
const K=[61,62,63,64,65,66,67,68,69];
const w=putWeights(K,66), N=10;
const legs=w.map(x=>({strike:x.strike,tokens:x.weight*N}));
assert(w.every(x=>x.weight>0));
// payoff equals ideal put at interval midpoints, never off by more than half a step
let worst=0;for(let S=58;S<=70;S+=0.05){const d=Math.abs(stripPayoff(legs,S)-idealPut(S,66,N));if(S>=61)worst=Math.max(worst,d)}
console.log('put worst error (S>=61) per 10 units:',worst.toFixed(2),'max payout',legs.reduce((a,l)=>a+l.tokens,0));
assert(worst<=N*0.5+1e-6);
const wc=callWeights(K,64);const lc=wc.map(x=>({strike:x.strike,tokens:x.weight*N}));
let wc2=0;for(let S=60;S<=70;S+=0.05){if(S<=68)wc2=Math.max(wc2,Math.abs(stripPayoff(lc,S,'yes')-idealCall(S,64,N)))}
console.log('call worst error',wc2.toFixed(2));assert(wc2<=N*0.5+1e-6);
assert.deepEqual(impliedDensity([1,2,3],[0.9,0.5,0.1]).map(d=>+d.mass.toFixed(2)),[0.4,0.4]);
console.log('ok');
