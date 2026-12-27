// Dedicated bench sitting pose, eased state machine, subtle idle animation,
// and per-character seated geometry/camera metrics for 奶蛙 (frog) and 牛来 (niulai).
// Zero per-frame allocations: all state and math operate on scalar primitives
// and a single pre-allocated sample record per sitMotion controller.
import playerConfig from './player.json';
import {height as NIULAI_HEIGHT} from './niulai-mesh.js';

const {sin,max,min,floor,PI}=Math;
const PLAYER_HEIGHT=playerConfig.height;
const clamp=(x,lo,hi)=>x<lo?lo:x>hi?hi:x;
const unit=x=>x<=0?0:x>=1?1:x;
const lerp=(a,b,t)=>a+(b-a)*t;
const ease=x=>{const t=unit(x);return t*t*(3-2*t)};

export const SIT_DEFAULTS=Object.freeze({
 enterDuration:.36,
 exitDuration:.30,
 idleTickMs:110
});

// Exact measured world-metre metrics (root.scale = player.height = 1.34).
// Convention: actor.root.position is locked to slot.position ([sx, seatHeight, sz]);
// sit-pose applies rootYOffset internally inside the character rig so butt & thighs
// rest flush on seatHeight without floating or sinking.
export const SIT_METRICS=Object.freeze({
 frog:Object.freeze({
    standingHeight:1.34,
    seatedHipHeight:.301,
    rootYOffset:-.301,
    seatedEyeHeight:.935,
    seatedHeadHeight:1.029,
    seatedPivotHeight:.604,
    cameraHeightDelta:-.301,
    seatedLabelHeight:1.28,
    seatedWidth:.788,
    standingWidth:.829,
    backDepth:.306,
    soleBelowSeat:.119
 }),
 niulai:Object.freeze({
    standingHeight:1.346,
    seatedHipHeight:.282,
    rootYOffset:-.282,
    seatedEyeHeight:.853,
    seatedHeadHeight:1.052,
    seatedPivotHeight:.623,
    cameraHeightDelta:-.282,
    seatedLabelHeight:1.30,
    seatedWidth:.677,
    standingWidth:.734,
    backDepth:.243,
    soleBelowSeat:.094
 })
});

export function getSitMetrics(id){
 return SIT_METRICS[id]||SIT_METRICS.frog
}

export function sitWeightOf(sit){
 if(!sit)return 0;
 if(sit===true)return 1;
 if(typeof sit==='number')return unit(sit);
 if(sit.weight!=null)return unit(sit.weight);
 return sit.state==='seated'?1:0
}

// Periodic natural blink while seated (~4.1s cadence, 0.22s pulse + occasional
// double-blink; wide enough to register cleanly even on 100-120ms idle redraws).
export function sitBlink(sit){
 const w=sitWeightOf(sit);
 if(w<=0||(typeof sit==='object'&&sit.blink===false))return 0;
 const t=typeof sit==='object'?(sit.time||0)+(sit.seed||0):0;
 const period=4.1;
 const cycle=((t%period)+period)%period;
 if(cycle>=.45&&cycle<.67)return sin((cycle-.45)/.22*PI)*w;
 if(cycle>=.80&&cycle<1.00&&floor(max(0,t)/period)%3===2)return sin((cycle-.80)/.20*PI)*w;
 return 0
}

// Smooth eased sit transition controller:
//   standing -> entering (0.36s) -> seated -> exiting (0.30s) -> standing
// Supports instant snap for remote players joining/entering AOI or forced exits.
// `now` uses milliseconds (performance.now()), matching kickMotion().
export function sitMotion(options){
 const enterDuration=clamp(options?.enterDuration??SIT_DEFAULTS.enterDuration,.05,2);
 const exitDuration=clamp(options?.exitDuration??SIT_DEFAULTS.exitDuration,.05,2);
 let state='standing',weight=0,fromWeight=0,startedAt=0,seatedAt=0,duration=enterDuration;
 let seed=options?.seed||0,applySeatOffset=options?.applySeatOffset!==false,seatOffset;
 const out={
    state:'standing',weight:0,progress:0,time:0,seed,
    active:false,seated:false,transitioning:false,
    applySeatOffset,seatOffset:undefined
 };

 function syncOut(now){
    out.state=state;
    out.weight=weight;
    out.progress=weight;
    out.time=state==='standing'?0:max(0,(now-seatedAt)/1000);
    out.seed=seed;
    out.active=state!=='standing';
    out.seated=state==='seated';
    out.transitioning=state==='entering'||state==='exiting';
    out.applySeatOffset=applySeatOffset;
    out.seatOffset=seatOffset
 }

 function advance(now){
    if(state==='standing'){weight=0;return}
    if(state==='seated'){weight=1;return}
    const elapsed=max(0,(now-startedAt)/1000);
    const u=duration>0?unit(elapsed/duration):1;
    const e=ease(u);
    if(state==='entering'){
       weight=fromWeight+(1-fromWeight)*e;
       if(u>=1){state='seated';weight=1}
    }else{
       weight=fromWeight*(1-e);
       if(u>=1){state='standing';weight=0}
    }
 }

 function enter(now=performance.now(),opts){
    if(opts){
       if(opts.seed!=null)seed=opts.seed;
       if(opts.applySeatOffset!=null)applySeatOffset=opts.applySeatOffset;
       if('seatOffset' in opts)seatOffset=opts.seatOffset
    }
    if(opts?.instant){
       const wasStanding=state==='standing';
       state='seated';weight=fromWeight=1;startedAt=now;
       if(wasStanding)seatedAt=now;
       syncOut(now);
       return out
    }
    advance(now);
    if(state==='seated'||state==='entering'){syncOut(now);return out}
    const cur=weight;
    if(state==='standing')seatedAt=now;
    state='entering';fromWeight=cur;startedAt=now;
    duration=max(.06,enterDuration*(1-cur));
    syncOut(now);
    return out
 }

 function exit(now=performance.now(),opts){
    if(opts?.instant){
       state='standing';weight=fromWeight=0;startedAt=now;
       syncOut(now);
       return null
    }
    advance(now);
    if(state==='standing'||state==='exiting'){
       syncOut(now);
       return state==='standing'?null:out
    }
    const cur=weight;
    state='exiting';fromWeight=cur;startedAt=now;
    duration=max(.06,exitDuration*cur);
    syncOut(now);
    return out
 }

 function snap(seated,now=performance.now(),opts){
    if(seated){
       if(opts){
          if(opts.seed!=null)seed=opts.seed;
          if(opts.applySeatOffset!=null)applySeatOffset=opts.applySeatOffset;
          if('seatOffset' in opts)seatOffset=opts.seatOffset
       }
       const wasStanding=state==='standing';
       state='seated';weight=fromWeight=1;startedAt=now;
       if(wasStanding)seatedAt=now;
       syncOut(now);
       return out
    }
    state='standing';weight=fromWeight=0;startedAt=now;
    syncOut(now);
    return null
 }

 function reset(){
    state='standing';weight=fromWeight=0;startedAt=seatedAt=0;
    syncOut(0)
 }

 function sample(now=performance.now()){
    advance(now);
    syncOut(now);
    return state==='standing'?null:out
 }

 return {
    enter,exit,snap,reset,sample,
    get state(){return state},
    get weight(){return weight},
    get active(){return state!=='standing'},
    get seated(){return state==='seated'},
    get transitioning(){return state==='entering'||state==='exiting'}
 }
}

function seatShift(metrics,sit,w){
 if(typeof sit==='object'&&sit.applySeatOffset===false)return 0;
 const offset=typeof sit==='object'&&sit.seatOffset!=null?sit.seatOffset:metrics.rootYOffset;
 return offset/PLAYER_HEIGHT*w
}

// Dedicated 奶蛙 (frog) sit pose.
// Prioritizes keeping seated hips & legs firmly anchored on seatHeight even when
// laughing; preserves laugh's upper-body grin, folded belly arms & chuckle.
export function applyFrogSit(body,limbs,sit,laughing=false){
 const w=sitWeightOf(sit);
 if(w<=0)return;
 const t=typeof sit==='object'?(sit.time||0)+(sit.seed||0):0;
 const idle=w*w;
 const breath=.5+.5*sin(t*2.15);
 const sway=sin(t*.85);
 const glance=sin(t*.52+.7);
 const shift=seatShift(SIT_METRICS.frog,sit,w);

 if(laughing){
    const lx=clamp(body.rotation.x*.42,-.18,.34);
    const ly=body.rotation.y*.65;
    const lz=body.rotation.z*.62;
    const bounce=max(0,body.position.y-.315)*.55;
    body.position.x=0;
    body.position.y=lerp(body.position.y,.312+bounce,w)+shift;
    body.position.z=0;
    body.rotation.set(
       lerp(body.rotation.x,-.03+lx,w),
       lerp(body.rotation.y,ly,w),
       lerp(body.rotation.z,lz,w)
    )
 }else{
    body.position.x=lerp(body.position.x,0,w);
    body.position.y=lerp(body.position.y,.312+.0018*breath*idle,w)+shift;
    body.position.z=lerp(body.position.z,0,w);
    body.rotation.set(
       lerp(body.rotation.x,-.04-.012*breath*idle,w),
       lerp(body.rotation.y,.030*glance*idle,w),
       lerp(body.rotation.z,.010*sway*idle,w)
    );
    body.scale.set(
       lerp(body.scale.x,1.015+.007*breath*idle,w),
       lerp(body.scale.y,.990+.005*breath*idle,w),
       lerp(body.scale.z,1.015+.007*breath*idle,w)
    )
 }

 for(let i=0;i<limbs.length;i++){
    const {s,leg,knee,ankle,arm,wrist}=limbs[i];
    const footWave=sin(t*1.45+s*.65)*idle;
    // Hips & legs stay firmly seated on the bench even during laugh.
    leg.scale.y=1;
    leg.position.set(
       s*.106,
       lerp(leg.position.y,.304,w)+shift,
       lerp(leg.position.z,.045,w)
    );
    leg.rotation.set(
       lerp(leg.rotation.x,-1.42,w),
       lerp(leg.rotation.y,s*.12,w),
       lerp(leg.rotation.z,s*.21,w)
    );
    knee.rotation.x=lerp(knee.rotation.x,1.04+.022*footWave,w);
    ankle.rotation.x=lerp(ankle.rotation.x,.24+.042*footWave,w);
    if(!laughing){
       arm.rotation.set(
          lerp(arm.rotation.x,(sit.theater?-.56:-.08)-.015*breath*idle,w),
          // Rest the forearms closer to the lap between theater armrests.
          lerp(arm.rotation.y,s*(sit.theater?-.28:.09),w),
          lerp(arm.rotation.z,-s*((sit.theater?.21:.105)-.008*breath*idle),w)
       );
       wrist.rotation.x=lerp(wrist.rotation.x,.14,w)
    }
 }
}

// Dedicated 牛来 (niulai) sit pose.
// Prioritizes seated hips & legs on seatHeight; blends upper-body head & cupped
// calling arms cleanly when calling ("喊妈妈", callReach in [0, 1]).
export function applyNiulaiSit(body,head,limbs,sit,callReach=0){
 const w=sitWeightOf(sit);
 if(w<=0)return;
 const t=typeof sit==='object'?(sit.time||0)+(sit.seed||0):0;
 const idle=w*w;
 const breath=.5+.5*sin(t*2.05);
 const sway=sin(t*.80);
 const glance=sin(t*.48+1.1);
 const nod=sin(t*1.05);
 const call=unit(callReach);
 const shift=seatShift(SIT_METRICS.niulai,sit,w);

 body.position.x=lerp(body.position.x,0,w);
 body.position.y=lerp(body.position.y,.312+.0018*breath*idle,w)+shift;
 body.position.z=lerp(body.position.z,0,w);
 const targetBx=-.035-.010*breath*idle+(call>0?body.rotation.x*.72*call:0);
 body.rotation.set(
    lerp(body.rotation.x,targetBx,w),
    lerp(body.rotation.y,.018*glance*idle*(1-call),w),
    lerp(body.rotation.z,.009*sway*idle*(1-call),w)
 );
 body.scale.set(
    lerp(body.scale.x,1.012+.007*breath*idle,w),
    lerp(body.scale.y,.992+.005*breath*idle,w),
    lerp(body.scale.z,1.012+.007*breath*idle,w)
 );

 const upperW=w*(1-call);
 head.rotation.set(
    lerp(head.rotation.x,.035+.022*nod*idle,upperW),
    lerp(head.rotation.y,.042*glance*idle,upperW),
    lerp(head.rotation.z,.015*sway*idle,upperW)
 );

 const hipX=113/NIULAI_HEIGHT;
 for(let i=0;i<limbs.length;i++){
    const {s,leg,knee,ankle,arm,wrist}=limbs[i];
    const footWave=sin(t*1.40+s*.65)*idle;
    // Niulai legs live under mirror.scale.x = side, so positive y & z spread
    // both legs symmetrically outward.
    leg.scale.y=1;
    leg.position.set(
       hipX,
       lerp(leg.position.y,.308,w)+shift,
       lerp(leg.position.z,.042,w)
    );
    leg.rotation.set(
       lerp(leg.rotation.x,-1.45,w),
       lerp(leg.rotation.y,.07,w),
       lerp(leg.rotation.z,.14,w)
    );
    knee.rotation.x=lerp(knee.rotation.x,1.09+.022*footWave,w);
    ankle.rotation.set(
       lerp(ankle.rotation.x,.22+.040*footWave,w),
       lerp(ankle.rotation.y,.09,w),
       0
    );
    arm.rotation.set(
       lerp(arm.rotation.x,-.62-.015*breath*idle,upperW),
       0,
       lerp(arm.rotation.z,-s*(.38-.010*breath*idle),upperW)
    );
    wrist.rotation.set(
       lerp(wrist.rotation.x,.32,upperW),
       0,
       lerp(wrist.rotation.z,-s*.22,upperW)
    )
 }
}
