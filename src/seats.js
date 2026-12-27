// Outdoor seating controller: O(1) spatial hash index over src/seats.json,
// floor/LOS/hysteresis nearby query, multi-slot & concurrent conflict handling,
// smooth sit/stand state machine with action chaining, safe stand-up solver,
// desktop/mobile prompt UI, and strictly lazy ?seatDebug=1 overlay + jumper.
import * as T from 'three';
import seatsCatalog from './seats.json';
import playerConfig from './player.json';
import {SIT_DEFAULTS,sitMotion} from './sit-pose.js';
import * as outside from './outdoors.js';
import {toMap} from './campus-data.js';

const CELL=4;
const cellCoord=v=>Math.floor(v/CELL);
const cellKey=(cx,cz)=>cx+65536*cz;

function rotateY(offset,yaw){
 const [ox=0,oy=0,oz=0]=offset||[];
 const c=Math.cos(yaw),s=Math.sin(yaw);
 return [ox*c+oz*s,oy,-ox*s+oz*c]
}

export function createSeatIndex(catalog=seatsCatalog){
 const rawSeats=Array.isArray(catalog?.seats)?catalog.seats:[];
 const seats=[],seatMap=new Map(),slotMap=new Map(),grid=new Map();
 for(const raw of rawSeats){
    if(!raw?.id||!Array.isArray(raw.slots)||!raw.slots.length)continue;
    const id=String(raw.id);
    const pos=Array.isArray(raw.position)?[+raw.position[0]||0,+raw.position[1]||0,+raw.position[2]||0]:[0,0,0];
    const seatHeight=Number.isFinite(raw.seatHeight)?raw.seatHeight:pos[1];
    const floorHeight=Number.isFinite(raw.floorHeight)?raw.floorHeight:Math.max(0,seatHeight-.45);
    const yaw=Number.isFinite(raw.yaw)?raw.yaw:0;
    const interactRadius=Number.isFinite(raw.interactRadius)?raw.interactRadius:1.8;
    const hasBackrest=Boolean(raw.hasBackrest);
    const seat={
       id,
       type:String(raw.type||'bench'),
       area:String(raw.area||raw.district||'校园室外'),
       position:pos,
       seatHeight,
       floorHeight,
       yaw,
       interactRadius,
       hasBackrest,
       standOffset:Array.isArray(raw.standOffset)?raw.standOffset.slice(0,3):null,
       length:Number.isFinite(raw.length)?raw.length:null,
       depth:Number.isFinite(raw.depth)?raw.depth:null,
       slots:[]
    };
    for(let i=0;i<raw.slots.length;i++){
       const rs=raw.slots[i];
       if(!rs)continue;
       const slotId=Number.isInteger(rs.id)?rs.id:i;
       const slotYaw=Number.isFinite(rs.yaw)?rs.yaw:yaw+(Number.isFinite(rs.yawOffset)?rs.yawOffset:0);
       let slotPos;
       if(Array.isArray(rs.position)&&rs.position.length>=3){
          slotPos=[+rs.position[0],Number.isFinite(rs.position[1])?+rs.position[1]:seatHeight,+rs.position[2]]
       }else{
          const d=rotateY(rs.offset||[0,0,0],yaw);
          slotPos=[pos[0]+d[0],Number.isFinite(rs.offset?.[1])?pos[1]+d[1]:seatHeight,pos[2]+d[2]]
       }
       const key=id+':'+slotId;
       const slot={
          id:slotId,
          seatId:id,
          slotId,
          key,
          position:slotPos,
          offset:Array.isArray(rs.offset)?rs.offset.slice(0,3):[0,0,0],
          yaw:slotYaw,
          yawOffset:Number.isFinite(rs.yawOffset)?rs.yawOffset:slotYaw-yaw,
          seatHeight:slotPos[1],
          hasBackrest,
          rearEntry:seat.type==='theater'&&rs.standPosition?.[2]<slotPos[2],
          standPosition:Array.isArray(rs.standPosition)&&rs.standPosition.length>=3?rs.standPosition.slice(0,3):null,
          standOffset:Array.isArray(rs.standOffset)&&rs.standOffset.length>=3?rs.standOffset.slice(0,3):null,
          seat
       };
       seat.slots.push(slot);
       slotMap.set(key,slot)
    }
    if(!seat.slots.length)continue;
    seats.push(seat);
    seatMap.set(id,seat);
    // Index every slot's interact footprint so large ring/tree-pit benches and
    // long pergola benches are always found from any outer slot in O(1).
    const pad=interactRadius+.65;
    const seen=new Set();
    for(const slot of seat.slots){
       const x0=cellCoord(slot.position[0]-pad),x1=cellCoord(slot.position[0]+pad);
       const z0=cellCoord(slot.position[2]-pad),z1=cellCoord(slot.position[2]+pad);
       for(let cx=x0;cx<=x1;cx++)for(let cz=z0;cz<=z1;cz++){
          const k=cellKey(cx,cz);
          if(seen.has(k))continue;
          seen.add(k);
          let bucket=grid.get(k);
          if(!bucket){bucket=[];grid.set(k,bucket)}
          bucket.push(seat)
       }
    }
 }
 function queryNearby(x,z){
    return grid.get(cellKey(cellCoord(x),cellCoord(z)))||null
 }
 function resolveSeatSlot(seatId,slotId){
    if(seatId==null||slotId==null)return null;
    const slot=slotMap.get(seatId+':'+slotId);
    if(!slot)return null;
    return {
       seatId:slot.seatId,
       slotId:slot.slotId,
       position:slot.position,
       yaw:slot.yaw,
       seatHeight:slot.seatHeight,
       hasBackrest:slot.hasBackrest,
       rearEntry:slot.rearEntry,
       seat:slot.seat
    }
 }
 return {seats,seatMap,slotMap,queryNearby,resolveSeatSlot}
}

// Known water planes from src/water.js (fallback guard if walkable grid misses an edge terrace).
function isWaterHazard(x,y,z){
 if(x>=-126&&x<=-72&&z>=-32&&z<=0&&y<=.42)return true;
 if(x>=-44&&x<=-8&&z>=-24&&z<=6&&y<=.40)return true;
 if(Math.hypot(x+26.2,z-27.3)<1.25&&y<=.58)return true;
 return false
}

const FAIL_TEXT={
 occupied:'座位已满',
 full:'座位已满',
 too_far:'离座位太远，再靠近一点',
 invalid_state:'当前状态无法入座',
 invalid_seat:'该座位当前不可用',
 invalid_slot:'该位置当前不可用',
 already_sitting:'已在座位上'
};

const EIGHT_DIRS=Array.from({length:8},(_,i)=>{
 const a=i*Math.PI/4;
 return [Math.sin(a),Math.cos(a)]
});

export function createSeats({
 scene,getPlayer,getVisit,getFly,getLive,getPhoto,getMobile,
 scheduleView,redraw,startMoving,manualTakeover,walkPosition,walkHud,contextFor,selectWalk,
 catalog=seatsCatalog
}){
 const index=createSeatIndex(catalog);
 const motion=sitMotion();
 const debugEnabled=typeof location!=='undefined'&&new URLSearchParams(location.search).get('seatDebug')==='1';

 // Scratch vectors (zero per-frame allocations).
 const _rayOrig=new T.Vector3(),_rayDir=new T.Vector3(),_probe=new T.Vector3();

 // State machine: 'standing' | 'requesting' | 'entering' | 'seated' | 'exiting'
 let phase='standing';
 let activeSeat=null,activeSlot=null;
 let exitSeat=null,exitSlot=null;
 let requestSeat=null,requestSlot=null,requestTimer=0,retryCount=0;
 const triedSlots=new Set();
 let pendingJump=false;
 let idleTimer=0,toastTimer=0,toastText='';

 // Visual transition anchors.
 const fromPos={x:0,y:0,z:0};
 const preSitPos={x:0,y:0,z:0,valid:false};
 let fromYaw=0,seatGroundY=0;

 // Nearby prompt state + anti-flicker hysteresis.
 let candidateSeat=null,candidateSlot=null,candidateFull=false;
 let lastCandidateSwitchAt=0,lastPhotoActive=false;
 let lastQX=Infinity,lastQY=Infinity,lastQZ=Infinity,lastQYaw=Infinity,lastQAt=-Infinity;
 let lastStandDebug=null;

 const visualOut={
    pose:null,weight:0,state:'standing',transitioning:false,
    yaw:0,slotX:0,slotY:0,slotZ:0,
    fromX:0,fromY:0,fromZ:0,fromYaw:0,
    groundY:0,hasBackrest:false
 };

 // ---------- Desktop Prompt UI + Toast (scoped <style>, zero pack.cjs edits) ----------
 let uiReady=false,promptBtn=null,promptWrap=null,toastEl=null;
 function ensureUI(){
    if(uiReady||typeof document==='undefined')return;
    uiReady=true;
    const style=document.createElement('style');
    style.id='seatStyles';
    style.textContent=`
 #seatPromptWrap{position:fixed;z-index:5;left:50%;bottom:186px;translate:-50% 0;display:flex;flex-direction:column;align-items:center;gap:6px;pointer-events:none;font:600 13px/1.35 "Microsoft YaHei UI","PingFang SC",sans-serif}
 body:not(.walking) #seatPromptWrap,body.riding #seatPromptWrap,body.touchMode #sitPrompt{display:none!important}
 #seatPromptWrap [hidden]{display:none!important}
 #sitPrompt{pointer-events:auto;display:flex;align-items:center;gap:8px;padding:7px 14px;border-radius:999px;background:#102f39eb;color:#fff;border:1px solid #8ef2db55;box-shadow:0 4px 16px #07222b3d;cursor:pointer;white-space:nowrap;transition:transform .12s ease,background .15s ease}
 #sitPrompt:hover:not(:disabled){background:#164854;color:#fff}
 #sitPrompt:active:not(:disabled){transform:scale(.96)}
 #sitPrompt:disabled{opacity:.78;cursor:default;background:#263d47e8;border-color:#ffffff2e;color:#d6e4e7}
 #sitPrompt kbd{display:inline-grid;place-items:center;min-width:20px;height:20px;padding:0 5px;border-radius:6px;background:#7ff0d5;color:#0e3335;font:700 12px/1 system-ui;box-shadow:0 1px #06302d55}
 body.sitting #sitPrompt{background:#183a46f0;border-color:#ffdf8c88}
 body.sitting #sitPrompt kbd{background:#ffda73;color:#3b2508}
 #sitPrompt small{font-weight:500;font-size:11px;color:#b8ddd6;margin-left:2px}
 body.sitting #sitPrompt small{color:#ffe8b3}
 #sitToast{pointer-events:none;padding:6px 13px;border-radius:999px;background:#3c2512eb;color:#ffe6b5;border:1px solid #ffbe6b55;font-size:12px;box-shadow:0 3px 12px #00000033;white-space:nowrap}
 .mouseLook #seatPromptWrap{bottom:62px}
 .mouseLook #sitPrompt small{display:none}
 body:has(#pitch:not([hidden])) #seatPromptWrap{bottom:238px}
 body.touchMode #seatPromptWrap{bottom:auto;top:calc(var(--panelTop,62px) + 6px);z-index:6}
 .night #sitPrompt{background:#0d2136f0;border-color:#93d8fa45}
 .night body.sitting #sitPrompt,.night.sitting #sitPrompt{border-color:#ffdb8f75}
 @media(max-height:550px){body:not(.touchMode):not(.mouseLook) #seatPromptWrap{bottom:132px}}
`;
    document.head.append(style);
    promptWrap=document.createElement('div');
    promptWrap.id='seatPromptWrap';
    toastEl=document.createElement('div');
    toastEl.id='sitToast';
    toastEl.setAttribute('role','status');
    toastEl.hidden=true;
    promptBtn=document.createElement('button');
    promptBtn.id='sitPrompt';
    promptBtn.type='button';
    promptBtn.hidden=true;
    promptBtn.onclick=()=>{promptBtn.blur();toggle()};
    promptWrap.append(toastEl,promptBtn);
    document.body.append(promptWrap)
 }

 function showToast(msg,ms=2200){
    ensureUI();
    toastText=msg;
    if(toastEl){
       toastEl.textContent=msg;
       toastEl.hidden=!msg
    }
    clearTimeout(toastTimer);
    if(msg){
       toastTimer=setTimeout(()=>{
          toastTimer=0;toastText='';
          if(toastEl)toastEl.hidden=true
       },ms)
    }
 }

 function syncUI(){
    ensureUI();
    const visit=getVisit(),player=getPlayer(),photo=getPhoto();
    const seated=phase==='entering'||phase==='seated';
    const requesting=phase==='requesting';
    const hiddenGlobal=!visit||!player||player.m.riding||photo?.active||!!document.getElementById('cover')||!!document.querySelector('dialog[open]');
    if(typeof document!=='undefined'){
       document.body.classList.toggle('sitting',seated)
    }
    const touchBtn=typeof document!=='undefined'?document.getElementById('touchSit'):null;
    if(hiddenGlobal){
       if(promptBtn)promptBtn.hidden=true;
       if(touchBtn)touchBtn.hidden=true;
       return
    }
    if(seated){
       if(promptBtn){
          promptBtn.hidden=false;promptBtn.disabled=false;
          promptBtn.innerHTML='<kbd>G</kbd><span>起身</span><small>WASD / 空格也可起身</small>';
          promptBtn.setAttribute('aria-label','起身 (G)')
       }
       if(touchBtn){
          touchBtn.hidden=false;touchBtn.disabled=false;
          const label=touchBtn.querySelector('span');
          if(label)label.textContent='起身';
          touchBtn.setAttribute('aria-label','起身')
       }
       return
    }
    if(requesting){
       if(promptBtn){
          promptBtn.hidden=false;promptBtn.disabled=true;
          promptBtn.innerHTML='<span>正在入座…</span>';
          promptBtn.setAttribute('aria-label','正在入座')
       }
       if(touchBtn){
          touchBtn.hidden=false;touchBtn.disabled=true;
          const label=touchBtn.querySelector('span');
          if(label)label.textContent='入座中';
          touchBtn.setAttribute('aria-label','正在入座')
       }
       return
    }
    if(candidateSeat){
       if(candidateFull||!candidateSlot){
          if(promptBtn){
             promptBtn.hidden=false;promptBtn.disabled=true;
             promptBtn.innerHTML='<span>座位已满</span>';
             promptBtn.setAttribute('aria-label','座位已满')
          }
          if(touchBtn){
             touchBtn.hidden=false;touchBtn.disabled=true;
             const label=touchBtn.querySelector('span');
             if(label)label.textContent='已满';
             touchBtn.setAttribute('aria-label','座位已满')
          }
       }else{
          const caption=candidateSeat.type==='theater'
             ? '坐下 · '+candidateSeat.area+(candidateSlot.id+1)+'座' : '坐下';
          if(promptBtn){
             promptBtn.hidden=false;promptBtn.disabled=false;
             promptBtn.innerHTML='<kbd>G</kbd><span>坐下</span>';
             promptBtn.querySelector('span').textContent=caption;
             promptBtn.setAttribute('aria-label',caption+' (G)')
          }
          if(touchBtn){
             touchBtn.hidden=false;touchBtn.disabled=false;
             const label=touchBtn.querySelector('span');
             if(label)label.textContent='坐下';
             touchBtn.setAttribute('aria-label',caption)
          }
       }
    }else{
       if(promptBtn)promptBtn.hidden=true;
       if(touchBtn)touchBtn.hidden=true
    }
 }

 // ---------- Occupancy Helper (strictly independent of 15-player render cap) ----------
 function isOnlineSeats(){
    const live=getLive?.();
    return !!(live?.isOnlineMode?.()&&live?.isConnected?.()&&live?.seatsSupported?.())
 }
 function isSlotOccupied(seatId,slotId){
    const live=getLive?.();
    if(live?.isSlotOccupied)return !!live.isSlotOccupied(seatId,slotId);
    return false
 }

 // ---------- Eligibility & Wall/Obstacle LOS ----------
 function isEligibleToInteract(){
    const visit=getVisit(),player=getPlayer(),photo=getPhoto();
    if(!visit||!player||photo?.active)return false;
    if(typeof document!=='undefined'){
       if(document.getElementById('cover')||document.querySelector('dialog[open]'))return false;
       const rot=document.getElementById('rotateTip');
       if(rot&&rot.hidden===false)return false
    }
    const m=player.m;
    if(m.riding||m.air||player.motor.fallen||Math.abs(m.vy)>.01)return false;
    return true
 }

 function hasClearLOS(world,px,py,pz,sx,seatHeight,sz){
    // High ray (chest -> above backrest) blocks building walls, partitions & floors
    // while cleanly clearing all outdoor bench seats and backrests.
    let dx=sx-px,dy=(seatHeight+.85)-(py+1.05),dz=sz-pz;
    let len=Math.hypot(dx,dy,dz);
    if(len>.2){
       _rayOrig.set(px,py+1.05,pz);
       _rayDir.set(dx/len,dy/len,dz/len);
       if(world.distance(_rayOrig,_rayDir,len,false)<len-.16)return false
    }
    // Waist ray catches low walls, solid hedges & railings while tolerating the bench itself.
    dy=(seatHeight+.48)-(py+.65);
    len=Math.hypot(dx,dy,dz);
    if(len>.48){
       _rayOrig.set(px,py+.65,pz);
       _rayDir.set(dx/len,dy/len,dz/len);
       if(world.distance(_rayOrig,_rayDir,len,false)<len-.44)return false
    }
    return true
 }

 // ---------- Nearby Query with Floor/LOS/Hysteresis Guards ----------
 function evaluateSeat(seat,px,py,pz,camFwdX,camFwdZ,world,keepCurrent){
    // Floor / elevation guard (blocks interacting across storeys or off high ledges).
    if(Math.abs(py-seat.seatHeight)>1.25)return null;
    if(py>seat.seatHeight+.75||seat.seatHeight-py>1.20)return null;

    const theater=seat.type==='theater';
    if(theater&&Math.abs(py-seat.floorHeight)>.26)return null;
    const enterMax=seat.interactRadius+(keepCurrent?.18:0);
    // Match backend's per-slot tolerance (interactRadius + 0.75) with safety margin.
    const fallbackMax=theater?seat.interactRadius:seat.interactRadius+.55;
    let closestSlot=null,closestDist=Infinity;
    let bestFreeSlot=null,bestFreeDist=Infinity;
    let anyReachableFree=false;

    for(const slot of seat.slots){
       // Rows sharing a gap are selected by looking toward the chair.
       if(theater&&Math.abs(pz-slot.standPosition[2])>.28)continue;
       const hd=Math.hypot(px-slot.position[0],pz-slot.position[2]);
       if(hd<closestDist){closestDist=hd;closestSlot=slot}
       if(hd<=fallbackMax&&!isSlotOccupied(seat.id,slot.id)){
          anyReachableFree=true;
          if(hd<bestFreeDist){bestFreeDist=hd;bestFreeSlot=slot}
       }
    }
    if(!closestSlot||closestDist>enterMax)return null;

    const refSlot=bestFreeSlot||closestSlot;
    if(!refSlot.rearEntry&&!hasClearLOS(world,px,py,pz,refSlot.position[0],seat.seatHeight,refSlot.position[2]))return null;

    const refDist=bestFreeSlot?bestFreeDist:closestDist;
    const dx=refSlot.position[0]-px,dz=refSlot.position[2]-pz;
    const inv=refDist>.001?1/refDist:0;
    const align=inv?(dx*camFwdX+dz*camFwdZ)*inv:1;
    const score=refDist-(theater?.55:.35)*align+(anyReachableFree?0:.65);
    return {seat,slot:bestFreeSlot,full:!anyReachableFree,score,dist:refDist}
 }

 function updateNearby(now=performance.now(),force=false){
    const photoActive=!!getPhoto()?.active;
    if(photoActive!==lastPhotoActive){lastPhotoActive=photoActive;syncUI()}
    if(phase==='entering'||phase==='seated'||phase==='requesting'){
       if(debugEnabled)debug?.update(now);
       return
    }
    if(!isEligibleToInteract()){
       if(candidateSeat||candidateSlot){
          candidateSeat=candidateSlot=null;candidateFull=false;
          syncUI()
       }
       if(debugEnabled)debug?.update(now);
       return
    }
    const player=getPlayer(),fly=getFly();
    const {x:px,y:py,z:pz}=player.motor.position;
    const camYaw=fly.rotation.y;
    if(!force&&Math.hypot(px-lastQX,pz-lastQZ)<.03&&Math.abs(py-lastQY)<.03&&Math.abs(camYaw-lastQYaw)<.05&&(now-lastQAt)<120){
       return
    }
    lastQX=px;lastQY=py;lastQZ=pz;lastQYaw=camYaw;lastQAt=now;

    const bucket=index.queryNearby(px,pz);
    if(!bucket||!bucket.length){
       if(candidateSeat||candidateSlot){
          candidateSeat=candidateSlot=null;candidateFull=false;
          syncUI()
       }
       if(debugEnabled)debug?.update(now);
       return
    }
    // Three.js camera looks down -Z -> world forward on XZ is (-sin(yaw), -cos(yaw)).
    const camFwdX=-Math.sin(camYaw),camFwdZ=-Math.cos(camYaw);
    const world=player.world;
    let best=null,prevEval=null;
    for(const seat of bucket){
       const keep=candidateSeat?.id===seat.id;
       const res=evaluateSeat(seat,px,py,pz,camFwdX,camFwdZ,world,keep);
       if(!res)continue;
       if(keep)prevEval=res;
       if(!best||res.score<best.score)best=res
    }
    let chosen=best;
    if(prevEval&&best&&best.seat.id!==prevEval.seat.id){
       const freedSwitch=prevEval.full&&!best.full;
       if(!freedSwitch&&(best.score>=prevEval.score-.15||now-lastCandidateSwitchAt<150)){
          chosen=prevEval
       }
    }
    const prevSeatId=candidateSeat?.id,prevSlotId=candidateSlot?.id,prevFull=candidateFull;
    if(chosen){
       if(candidateSeat?.id!==chosen.seat.id)lastCandidateSwitchAt=now;
       candidateSeat=chosen.seat;
       candidateSlot=chosen.slot;
       candidateFull=chosen.full
    }else{
       candidateSeat=candidateSlot=null;candidateFull=false
    }
    if(candidateSeat?.id!==prevSeatId||candidateSlot?.id!==prevSlotId||candidateFull!==prevFull){
       syncUI()
    }
    if(debugEnabled)debug?.update(now)
 }

 // ---------- Safe Stand-Up Position Solver ----------
 function probeGroundBelowSeat(seat,slot,world){
    const [sx,,sz]=slot.position;
    const fwdX=Math.sin(slot.yaw),fwdZ=Math.cos(slot.yaw);
    // Probe slightly forward of the seat slats to read the true floor beneath feet.
    _probe.set(sx+fwdX*.45,seat.seatHeight+.25,sz+fwdZ*.45);
    const g=world.ground(_probe,.2);
    if(Number.isFinite(g)&&g>world.killY+1&&g<=seat.seatHeight-.04&&Math.abs(g-seat.floorHeight)<=.8)return g;
    return seat.floorHeight
 }

 function buildStandCandidates(seat,slot,savedPreSit){
    const [sx,,sz]=slot.position;
    const list=[],seen=new Set();
    const push=(x,z,tag,allowNear=false)=>{
       if(!Number.isFinite(x)||!Number.isFinite(z))return;
       const k=Math.round(x*20)+','+Math.round(z*20);
       if(seen.has(k))return;
       seen.add(k);
       list.push({x,z,tag,allowNear})
    };
    const addOffset=(off,tag)=>{
       if(!off||off.length<3)return;
       const [ox,,oz]=off;
       if(!Number.isFinite(ox)||!Number.isFinite(oz)||(Math.abs(ox)<.05&&Math.abs(oz)<.05))return;
       const rot=rotateY(off,slot.yaw);
       push(sx+rot[0],sz+rot[2],tag)
    };
    if(seat.type==='theater'){
       if(savedPreSit?.valid)push(savedPreSit.x,savedPreSit.z,'preSit',true);
       push(slot.standPosition[0],slot.standPosition[2],'rowGap',true);
       return list
    }
    if(slot.standPosition)push(slot.standPosition[0],slot.standPosition[2],'slot.standPosition');
    if(slot.standOffset)addOffset(slot.standOffset,'slot.standOffset');
    if(seat.standOffset)addOffset(seat.standOffset,'seat.standOffset');

    const radial=(deg,dist,tag)=>{
       const a=slot.yaw+deg*Math.PI/180;
       push(sx+Math.sin(a)*dist,sz+Math.cos(a)*dist,tag)
    };
    // 1. Preferred forward spots.
    for(const d of [.72,.92,1.15,.58])radial(0,d,'forward');
    // 2. Front diagonals.
    for(const d of [.78,1.06]){radial(28,d,'diag');radial(-28,d,'diag')}
    for(const d of [.82,1.10]){radial(55,d,'diag');radial(-55,d,'diag')}
    // 3. Backless benches can cleanly exit rearward before wide lateral detours.
    if(!seat.hasBackrest){
       for(const d of [.76,1.02])radial(180,d,'rear');
       for(const d of [.82]){radial(140,d,'rear');radial(-140,d,'rear')}
    }
    // 4. Lateral ends.
    for(const d of [.88,1.22]){radial(88,d,'side');radial(-88,d,'side')}
    // 5. Rear fallback for backed benches if front & sides are blocked.
    if(seat.hasBackrest){
       for(const d of [.85,1.12]){radial(135,d,'rear');radial(-135,d,'rear');radial(180,d,'rear')}
    }
    // 6. Saved pre-sit grounded location as last resort.
    if(savedPreSit?.valid)push(savedPreSit.x,savedPreSit.z,'preSit',true);
    return list
 }

 function validateStandCandidate(cand,seat,slot,world,requireGrid){
    const [sx,,sz]=slot.position;
    if(!cand.allowNear&&Math.hypot(cand.x-sx,cand.z-sz)<.42)return null;
    // Probe ground from slightly above seat/floor so we catch ground without starting above a roof.
    const probeY=Math.max(seat.floorHeight,seat.seatHeight)+.42;
    _probe.set(cand.x,probeY,cand.z);
    const g=world.ground(_probe,.2);
    if(!Number.isFinite(g)||g<=world.killY+1)return null;
    if(Math.abs(g-seat.floorHeight)>.65)return null;
    // Prevent standing on top of the bench seat slats or backrest.
    if(!cand.allowNear&&g>seat.seatHeight-.08)return null;

    const theater=seat.type==='theater';
    if(theater){
       if(Math.abs(g-seat.floorHeight)>.26)return null
    }else if(requireGrid){
       const wg=outside.walkable(cand.x,-cand.z,g);
       if(wg===null||Math.abs(wg-g)>.38)return null
    }else if(isWaterHazard(cand.x,g,cand.z)){
       return null
    }

    // Headroom check.
    _probe.set(cand.x,g,cand.z);
    const ceil=world.ceiling(_probe,g+.35,playerConfig.height);
    if(ceil<g+playerConfig.height-.03)return null;

    // Exit line-of-sight from seated torso to standing torso.
    const dx=cand.x-sx,dy=(g+.75)-(seat.seatHeight+.58),dz=cand.z-sz;
    const len=Math.hypot(dx,dy,dz);
    if(len>.12&&!slot.rearEntry){
       _rayOrig.set(sx,seat.seatHeight+.58,sz);
       _rayDir.set(dx/len,dy/len,dz/len);
       if(world.distance(_rayOrig,_rayDir,len,false)<len-.10)return null
    }

    // 8-direction capsule clearance at lower & upper body heights.
    const clearR=theater?.165:playerConfig.radius+.045;
    for(const h of [.42,.96]){
       _rayOrig.set(cand.x,g+h,cand.z);
       for(let i=0;i<8;i++){
          const [rx,rz]=EIGHT_DIRS[i];
          _rayDir.set(rx,0,rz);
          if(world.distance(_rayOrig,_rayDir,clearR,false)<clearR-.005)return null
       }
    }
    return {x:cand.x,y:g,z:cand.z,tag:cand.tag}
 }

 function solveStandPosition(seat,slot,savedPreSit,world){
    const candidates=buildStandCandidates(seat,slot,savedPreSit);
    const debugList=debugEnabled?[]:null;
    const theater=seat.type==='theater';
    let chosen=null;
    for(const requireGrid of theater?[false]:[true,false]){
       for(const cand of candidates){
          const ok=validateStandCandidate(cand,seat,slot,world,requireGrid);
          if(debugList&&(requireGrid||theater)){
             debugList.push({x:cand.x,y:ok?ok.y:seat.floorHeight,z:cand.z,ok:!!ok,chosen:false,tag:cand.tag})
          }
          if(ok&&!chosen){
             chosen=ok;
             if(debugList&&(requireGrid||theater))debugList[debugList.length-1].chosen=true;
             if(!debugList)return chosen
          }
       }
       if(chosen)break
    }
    if(debugEnabled){
       lastStandDebug={slot,chosen,candidates:debugList||[]}
    }
    if(chosen)return chosen;
    if(theater){
       // The authored gap is checked against the collision mesh for every
       // chair. Never fall back to a generic step onto the next backrest.
       const [x,y,z]=slot.standPosition;
       _probe.set(x,y,z);
       const floor=world.ground(_probe,playerConfig.stepUp);
       return {x,y:Math.abs(floor-y)<.26?floor:y,z,tag:'rowGap'}
    }
    if(savedPreSit?.valid){
       _probe.set(savedPreSit.x,savedPreSit.y+.35,savedPreSit.z);
       const g=world.ground(_probe,.25);
       const y=Number.isFinite(g)&&g>world.killY+1&&Math.abs(g-savedPreSit.y)<.7?g:savedPreSit.y;
       return {x:savedPreSit.x,y,z:savedPreSit.z,tag:'preSit-fallback'}
    }
    const [sx,,sz]=slot.position;
    return {x:sx+Math.sin(slot.yaw)*.72,y:seat.floorHeight,z:sz+Math.cos(slot.yaw)*.72,tag:'fallback'}
 }

 // ---------- Idle Animation Timer (Render-on-Demand Compliant) ----------
 function pauseTimers(){
    if(idleTimer){clearTimeout(idleTimer);idleTimer=0}
 }
 function scheduleIdle(){
    if(idleTimer||phase!=='seated'||document.hidden||getPhoto()?.active)return;
    idleTimer=setTimeout(()=>{
       idleTimer=0;
       if(phase==='seated'&&!document.hidden&&!getPhoto()?.active){
          scheduleView(false)
       }
    },SIT_DEFAULTS.idleTickMs)
 }

 // ---------- Sit / Stand State Machine ----------
 function clearRequest(){
    if(requestTimer){clearTimeout(requestTimer);requestTimer=0}
    requestSeat=requestSlot=null;retryCount=0;triedSlots.clear()
 }

 function beginSit(seat,slot,{instant=false}={}){
    clearRequest();
    pauseTimers();
    pendingJump=false;
    const player=getPlayer();
    if(!player)return false;
    // At the tables there is no path through the seat back.
    if(slot.rearEntry)instant=true;
    activeSeat=seat;activeSlot=slot;
    exitSeat=exitSlot=null;

    // Capture smooth start anchor from current visual root position/yaw.
    fromPos.x=player.root.position.x;
    fromPos.y=player.root.position.y;
    fromPos.z=player.root.position.z;
    fromYaw=player.root.rotation.y;
    seatGroundY=probeGroundBelowSeat(seat,slot,player.world);

    // Lock motor immediately at authoritative slot position.
    player.motor.sit(true,{x:slot.position[0],y:slot.position[1],z:slot.position[2]});
    walkPosition(toMap(player.motor.position));
    motion.enter(performance.now(),{instant,seed:(slot.id*1.37)%4.1});
    phase=instant?'seated':'entering';

    // Pre-compute stand-up preview for ?seatDebug=1.
    if(debugEnabled)solveStandPosition(seat,slot,preSitPos,player.world);

    syncUI();
    getLive?.()?.sendPose?.(true);
    if(debugEnabled)debug?.update(performance.now());
    if(!instant)startMoving();
    redraw(true);
    return true
 }

 function requestSit(seat,slot){
    if(!isEligibleToInteract())return false;
    const visit=getVisit(),player=getPlayer(),live=getLive?.();
    if(visit.guide)manualTakeover();
    live?.cancelKick?.();

    preSitPos.x=player.motor.position.x;
    preSitPos.y=player.motor.position.y;
    preSitPos.z=player.motor.position.z;
    preSitPos.valid=true;

    if(isOnlineSeats()){
       clearRequest();
       phase='requesting';
       requestSeat=seat;requestSlot=slot;
       triedSlots.add(slot.id);
       const sent=live.sit(seat.id,slot.id);
       if(!sent){
          clearRequest();phase='standing';
          showToast('连接未就绪，请稍后重试');
          syncUI();return false
       }
       requestTimer=setTimeout(()=>{
          requestTimer=0;
          if(phase==='requesting'){
             clearRequest();phase='standing';
             showToast('入座超时，请重试');
             syncUI()
          }
       },2500);
       syncUI();
       return true
    }
    return beginSit(seat,slot)
 }

 function standUp({chain='none',immediate=false,skipMove=false,notifyServer=true}={}){
    pauseTimers();
    if(phase==='requesting'){
       clearRequest();phase='standing';
       syncUI();return true
    }
    if(phase==='exiting'){
       if(immediate){
          motion.reset();phase='standing';pendingJump=false;
          exitSeat=exitSlot=null;activeSeat=activeSlot=null;
          syncUI();return true
       }
       if(chain==='jump')pendingJump=true;
       return true
    }
    if(phase!=='entering'&&phase!=='seated'){
       if(typeof document!=='undefined')document.body.classList.remove('sitting');
       return false
    }

    const player=getPlayer(),live=getLive?.();
    const seat=activeSeat,slot=activeSlot;
    if(notifyServer&&isOnlineSeats())live.stand();

    const standPos=(!skipMove&&player&&seat&&slot)?solveStandPosition(seat,slot,preSitPos,player.world):null;
    if(player){
       if(standPos){
          player.motor.sit(false,standPos);
          walkPosition(toMap(player.motor.position))
       }else{
          player.motor.sit(false)
       }
    }

    activeSeat=activeSlot=null;
    if(slot?.rearEntry&&!immediate){
       immediate=true;
       if(chain==='jump'&&player){player.jump();startMoving()}
    }
    if(immediate){
       motion.reset();
       phase='standing';pendingJump=false;
       exitSeat=exitSlot=null;
       syncUI();
       live?.sendPose?.(true);
       if(debugEnabled)debug?.update(performance.now());
       if(!skipMove)redraw();
       return true
    }

    exitSeat=seat;exitSlot=slot;
    motion.exit(performance.now());
    phase='exiting';
    pendingJump=chain==='jump';
    syncUI();
    live?.sendPose?.(true);
    if(debugEnabled)debug?.update(performance.now());
    startMoving();
    redraw(true);
    return true
 }

 function toggle(){
    const now=performance.now();
    if(phase==='entering'||phase==='seated')return standUp({chain:'none'});
    if(phase==='requesting')return false;
    updateNearby(now,true);
    if(!candidateSeat)return false;
    if(candidateFull||!candidateSlot){
       showToast('座位已满');
       return false
    }
    return requestSit(candidateSeat,candidateSlot)
 }

 function step(now=performance.now()){
    if(phase==='entering'){
       const sample=motion.sample(now);
       if(!sample||sample.seated){
          phase='seated';
          syncUI();
          scheduleIdle();
          if(debugEnabled)debug?.update(now)
       }
    }else if(phase==='exiting'){
       const sample=motion.sample(now);
       if(!sample){
          phase='standing';
          exitSeat=exitSlot=null;
          const doJump=pendingJump;
          pendingJump=false;
          syncUI();
          if(doJump){
             const player=getPlayer();
             if(player&&!player.m.air&&!player.m.riding&&!player.m.sitting){
                player.jump();
                startMoving()
             }
          }
          if(debugEnabled)debug?.update(now)
       }
    }
 }

 function sampleVisual(now=performance.now()){
    step(now);
    const sample=motion.sample(now);
    const slot=activeSlot||exitSlot;
    const seat=activeSeat||exitSeat;
    if(!sample||!slot||!seat)return null;
    sample.theater=seat.type==='theater';
    visualOut.pose=sample;
    visualOut.weight=sample.weight;
    visualOut.state=sample.state;
    visualOut.transitioning=sample.transitioning;
    visualOut.yaw=slot.yaw;
    visualOut.slotX=slot.position[0];
    visualOut.slotY=slot.position[1];
    visualOut.slotZ=slot.position[2];
    visualOut.fromX=fromPos.x;
    visualOut.fromY=fromPos.y;
    visualOut.fromZ=fromPos.z;
    visualOut.fromYaw=fromYaw;
    visualOut.groundY=seatGroundY;
    visualOut.hasBackrest=seat.hasBackrest;
    return visualOut
 }

 // ---------- Bridge Event Handler from src/live.js ----------
 function onSeatEvent(ev){
    if(!ev)return;
    const now=performance.now();
    if(ev.type==='sat'){
       if(ev.isSelf){
          const resolved=index.resolveSeatSlot(ev.seatId,ev.slotId);
          if(!resolved){
             clearRequest();phase='standing';
             getLive?.()?.stand?.();
             syncUI();return
          }
          const slot=index.slotMap.get(ev.seatId+':'+ev.slotId);
          if(phase==='requesting'||activeSlot?.key!==slot.key){
             beginSit(slot.seat,slot)
          }
       }else{
          // Never disturb local seated slot when others join!
          updateNearby(now,true)
       }
       return
    }
    if(ev.type==='stood'){
       if(ev.isSelf){
          if(phase==='requesting'||phase==='entering'||phase==='seated'){
             standUp({immediate:false,notifyServer:false})
          }
       }else{
          updateNearby(now,true)
       }
       return
    }
    if(ev.type==='sit_failed'){
       if(phase==='requesting'){
          const seat=requestSeat;
          if(ev.reason==='occupied'&&seat&&seat.type!=='theater'&&retryCount<2){
             const player=getPlayer();
             if(player){
                const {x:px,z:pz}=player.motor.position;
                const maxD=seat.interactRadius+.55;
                let nextSlot=null,bestD=Infinity;
                for(const s of seat.slots){
                   if(triedSlots.has(s.id)||isSlotOccupied(seat.id,s.id))continue;
                   const d=Math.hypot(px-s.position[0],pz-s.position[2]);
                   if(d<=maxD&&d<bestD){bestD=d;nextSlot=s}
                }
                if(nextSlot){
                   retryCount++;
                   triedSlots.add(nextSlot.id);
                   requestSlot=nextSlot;
                   clearTimeout(requestTimer);
                   requestTimer=setTimeout(()=>{
                      requestTimer=0;
                      if(phase==='requesting'){clearRequest();phase='standing';showToast('入座超时，请重试');syncUI()}
                   },2500);
                   if(getLive?.()?.sit?.(seat.id,nextSlot.id))return
                }
             }
          }
          clearRequest();
          phase='standing';
          showToast(FAIL_TEXT[ev.reason]||'暂时无法入座');
          syncUI();
          updateNearby(now,true)
       }
       return
    }
    if(ev.type==='reset'){
       if(phase!=='standing'||motion.active){
          standUp({immediate:true,skipMove:false,notifyServer:false})
       }
       candidateSeat=candidateSlot=null;candidateFull=false;
       syncUI();
       updateNearby(now,true);
       return
    }
    if(ev.type==='character_switch'){
       if(phase!=='standing'||motion.active){
          standUp({immediate:true,skipMove:false,notifyServer:true})
       }
       return
    }
 }

 // ---------- Strictly Lazy ?seatDebug=1 Overlay & Quick-Teleport Bar ----------
 const debug=debugEnabled?createDebugOverlay():null;
 function createDebugOverlay(){
    const group=new T.Group();
    group.name='SeatDebugOverlay';
    let overlayVisible=true;
    const COLORS={free:0x22c55e,selected:0x38bdf8,self:0xfacc15,occupied:0xf97316,full:0xef4444};
    const mats=Object.fromEntries(Object.entries(COLORS).map(([k,hex])=>[k,new T.MeshBasicMaterial({color:hex,side:T.DoubleSide,depthTest:false,transparent:true,opacity:.9})]));
    const pinMat=new T.MeshBasicMaterial({color:0xffffff,depthTest:false,transparent:true,opacity:.85});
    const ringMat=new T.MeshBasicMaterial({color:0x38bdf8,side:T.DoubleSide,depthTest:false,transparent:true,opacity:.35});
    const standOkMat=new T.MeshBasicMaterial({color:0x86efac,depthTest:false,transparent:true,opacity:.75});
    const standChosenMat=new T.MeshBasicMaterial({color:0x22c55e,depthTest:false});
    const standBadMat=new T.MeshBasicMaterial({color:0xef4444,depthTest:false,transparent:true,opacity:.55});
    const lineMat=new T.LineBasicMaterial({color:0x22c55e,depthTest:false});

    const discGeo=new T.CircleGeometry(.17,14);discGeo.rotateX(-Math.PI/2);
    const shaftGeo=new T.BoxGeometry(.04,.025,.42);shaftGeo.translate(0,.03,.21);
    const coneGeo=new T.ConeGeometry(.08,.18,8);coneGeo.rotateX(Math.PI/2);coneGeo.translate(0,.03,.48);
    const pinGeo=new T.OctahedronGeometry(.09,0);
    const candGeo=new T.SphereGeometry(.09,8,6);

    const slotMeshes=new Map(),rings=[],labels=[];
    const standGroup=new T.Group();standGroup.name='StandCandidates';group.add(standGroup);

    function makeSprite(text){
       const c=document.createElement('canvas');c.width=320;c.height=56;
       const ctx=c.getContext('2d');
       ctx.fillStyle='rgba(10,28,36,.86)';ctx.fillRect(4,4,312,48);
       ctx.strokeStyle='#38bdf8';ctx.lineWidth=2;ctx.strokeRect(4,4,312,48);
       ctx.fillStyle='#f0f9ff';ctx.font='bold 20px monospace';ctx.textAlign='center';ctx.textBaseline='middle';
       ctx.fillText(text,160,28,300);
       const tex=new T.CanvasTexture(c);
       const sp=new T.Sprite(new T.SpriteMaterial({map:tex,depthTest:false,transparent:true}));
       sp.scale.set(1.6,.28,1);sp.renderOrder=999;
       return sp
    }

    for(const seat of index.seats){
       const pin=new T.Mesh(pinGeo,pinMat);
       pin.position.set(seat.position[0],seat.seatHeight+.18,seat.position[2]);
       pin.renderOrder=995;
       group.add(pin);

       let maxSpread=0;
       for(const sl of seat.slots){
          maxSpread=Math.max(maxSpread,Math.hypot(sl.position[0]-seat.position[0],sl.position[2]-seat.position[2]))
       }
       const ringR=seat.interactRadius+maxSpread;
       const rGeo=new T.RingGeometry(Math.max(.2,ringR-.05),ringR,36);
       rGeo.rotateX(-Math.PI/2);
       const ring=new T.Mesh(rGeo,ringMat);
       ring.position.set(seat.position[0],seat.floorHeight+.04,seat.position[2]);
       ring.renderOrder=990;
       group.add(ring);
       rings.push({mesh:ring,seat});

       for(const slot of seat.slots){
          const sg=new T.Group();
          sg.position.set(slot.position[0],slot.position[1]+.015,slot.position[2]);
          sg.rotation.y=slot.yaw;
          const disc=new T.Mesh(discGeo,mats.free);disc.renderOrder=996;
          const shaft=new T.Mesh(shaftGeo,mats.free);shaft.renderOrder=997;
          const cone=new T.Mesh(coneGeo,mats.free);cone.renderOrder=997;
          sg.add(disc,shaft,cone);
          group.add(sg);
          slotMeshes.set(slot.key,{disc,shaft,cone,slot,seat});
          if(seat.type==='theater')continue; // Avoid allocating 690 debug canvases.
          const sp=makeSprite(`${seat.id} #${slot.id} (y=${slot.position[1].toFixed(2)})`);
          sp.position.set(slot.position[0],slot.position[1]+.65,slot.position[2]);
          sp.visible=false;
          group.add(sp);
          labels.push({sprite:sp,slot})
       }
    }
    scene?.add(group);

    // Quick-jump bar with auto-picked diverse representative outdoor seats.
    const reps=[],seenKeys=new Set();
    for(const seat of index.seats){
       const k=seat.type+'|'+seat.area;
       if(seenKeys.has(k))continue;
       seenKeys.add(k);reps.push(seat);
       if(reps.length>=12)break
    }
    if(reps.length<8){
       for(const seat of index.seats){
          if(!reps.includes(seat))reps.push(seat);
          if(reps.length>=8)break
       }
    }

    const bar=document.createElement('aside');
    bar.id='seatDebugBar';
    const isTouch=document.body.classList.contains('touchMode')||matchMedia('(pointer:coarse)').matches;
    bar.style.cssText=`position:fixed;z-index:12;right:10px;top:${isTouch?'54px':'78px'};max-width:${isTouch?'220px':'300px'};max-height:${isTouch?'32vh':'46vh'};overflow:auto;background:#0b222ce8;color:#e6f7f5;border:1px solid #38bdf866;border-radius:12px;padding:8px 10px;font:12px/1.45 monospace;box-shadow:0 6px 24px #0006`;
    const header=document.createElement('div');
    header.style.cssText='display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:6px';
    const totalSlots=index.slotMap.size;
    const title=document.createElement('strong');
    title.textContent=`SeatDebug (${index.seats.length}座/${totalSlots}席)`;
    const toggleBtn=document.createElement('button');
    toggleBtn.type='button';toggleBtn.textContent='隐藏标示';
    toggleBtn.style.cssText='padding:3px 7px;background:#194657;color:#fff;border-radius:6px;font-size:11px';
    toggleBtn.onclick=()=>{
       overlayVisible=!overlayVisible;group.visible=overlayVisible;
       toggleBtn.textContent=overlayVisible?'隐藏标示':'显示标示';redraw()
    };
    header.append(title,toggleBtn);
    const statusLine=document.createElement('div');
    statusLine.id='seatDebugState';
    statusLine.style.cssText='color:#8ee9d8;margin-bottom:6px;word-break:break-all';
    const btnGrid=document.createElement('div');
    btnGrid.style.cssText='display:flex;flex-wrap:wrap;gap:4px';

    function jumpTo(seatId){
       const seat=index.seatMap.get(seatId);
       if(!seat)return false;
       const slot=seat.slots[0];
       if(phase!=='standing')standUp({immediate:true,skipMove:true});
       if(!getVisit())selectWalk?.();
       const player=getPlayer(),fly=getFly();
       if(!player)return false;
       contextFor?.(null);
       const jumpSpots=[];
       if(slot.standPosition)jumpSpots.push([slot.standPosition[0],slot.standPosition[2]]);
       for(const dist of [1.2,.95,1.5,.8]){
          jumpSpots.push([slot.position[0]+Math.sin(slot.yaw)*dist,slot.position[2]+Math.cos(slot.yaw)*dist])
       }
       let tx=jumpSpots[0][0],tz=jumpSpots[0][1],ty=seat.floorHeight;
       for(const [cx,cz] of jumpSpots){
          const g=player.world.ground({x:cx,y:seat.seatHeight+.5,z:cz},.25);
          if(Number.isFinite(g)&&g>player.world.killY+1&&Math.abs(g-seat.floorHeight)<1){
             tx=cx;tz=cz;ty=g;
             if(slot.standPosition&&cx===slot.standPosition[0]&&cz===slot.standPosition[2])break;
             if(outside.walkable(cx,-cz,g)!==null)break
          }
       }
       player.motor.reset();
       walkPosition([tx,-tz,ty]);
       // Look directly at the seat.
       fly.lookAt(slot.position[0],seat.seatHeight+.2,slot.position[2]);
       walkHud?.();
       updateNearby(performance.now(),true);
       redraw();
       return true
    }

    for(const seat of reps){
       const b=document.createElement('button');
       b.type='button';
       b.textContent=`${seat.area}·${seat.type}(${seat.slots.length})`;
       b.title=`${seat.id} (${seat.slots.length} slots, h=${seat.seatHeight.toFixed(2)}m)`;
       b.style.cssText='padding:4px 7px;background:#143847;color:#d6f5f0;border:1px solid #38bdf844;border-radius:6px;font-size:11px;cursor:pointer';
       b.onclick=()=>{b.blur();jumpTo(seat.id)};
       btnGrid.append(b)
    }
    bar.append(header,statusLine,btnGrid);
    document.body.append(bar);

    let lastStandRef=null;
    function update(){
       const player=getPlayer();
       const pos=player?.motor?.position;
       for(const [key,entry] of slotMeshes){
          const {disc,shaft,cone,slot,seat}=entry;
          let stateKey='free';
          if(activeSlot?.key===key)stateKey='self';
          else if(isSlotOccupied(seat.id,slot.id))stateKey='occupied';
          else if(candidateSeat?.id===seat.id&&candidateFull)stateKey='full';
          else if(candidateSlot?.key===key)stateKey='selected';
          const mat=mats[stateKey];
          disc.material=shaft.material=cone.material=mat
       }
       if(pos){
          for(const {mesh,seat} of rings){
             const d=Math.hypot(pos.x-seat.position[0],pos.z-seat.position[2]);
             mesh.visible=overlayVisible&&d<36
          }
          for(const {sprite,slot} of labels){
             const d=Math.hypot(pos.x-slot.position[0],pos.z-slot.position[2]);
             sprite.visible=overlayVisible&&d<20
          }
          // Refresh stand-up candidates preview for active or candidate seat.
          const previewSlot=activeSlot||candidateSlot;
          const previewSeat=activeSeat||candidateSeat;
          if(previewSeat&&previewSlot&&lastStandRef!==previewSlot.key+':'+phase){
             lastStandRef=previewSlot.key+':'+phase;
             solveStandPosition(previewSeat,previewSlot,preSitPos,player.world);
             standGroup.clear();
             if(lastStandDebug){
                for(const c of lastStandDebug.candidates){
                   const sp=new T.Mesh(candGeo,c.chosen?standChosenMat:c.ok?standOkMat:standBadMat);
                   sp.position.set(c.x,c.y+.1,c.z);sp.renderOrder=998;
                   standGroup.add(sp)
                }
                if(lastStandDebug.chosen){
                   const ch=lastStandDebug.chosen;
                   const lGeo=new T.BufferGeometry().setFromPoints([
                      new T.Vector3(previewSlot.position[0],previewSlot.position[1]+.15,previewSlot.position[2]),
                      new T.Vector3(ch.x,ch.y+.15,ch.z)
                   ]);
                   const ln=new T.Line(lGeo,lineMat);ln.renderOrder=998;
                   standGroup.add(ln)
                }
             }
          }else if(!previewSlot&&lastStandRef){
             lastStandRef=null;standGroup.clear()
          }
       }
       statusLine.textContent=`state=${phase} | active=${activeSlot?.key||'-'} | near=${candidateSlot?.key||(candidateSeat?candidateSeat.id+'(FULL)':'-')}`;
    }

    globalThis.seatDebug={
       count:index.seats.length,
       slotCount:totalSlots,
       seats:index.seats,
       jumpTo,
       toggleOverlay(on){overlayVisible=on!=null?!!on:!overlayVisible;group.visible=overlayVisible;redraw()},
       getState:()=>({phase,active:activeSlot?.key||null,candidate:candidateSlot?.key||null,candidateFull})
    };
    return {update}
 }

 if(typeof window!=='undefined'){
    window.addEventListener('pagehide',pauseTimers)
 }

 return {
    index,
    resolveSeatSlot:index.resolveSeatSlot,
    onSeatEvent,
    updateNearby,
    sampleVisual,
    step,
    toggle,
    standUp,
    leave:standUp,
    syncUI,
    scheduleIdle,
    pauseTimers,
    isActive:()=>phase!=='standing'||motion.active,
    isSeated:()=>phase==='seated',
    isSeatedOrEntering:()=>phase==='entering'||phase==='seated'||phase==='requesting',
    isTransitioning:()=>phase==='entering'||phase==='exiting'||motion.transitioning,
    get state(){return phase},
    get activeSeat(){return activeSeat},
    get activeSlot(){return activeSlot},
    get candidateSeat(){return candidateSeat},
    get candidateSlot(){return candidateSlot}
 }
}
