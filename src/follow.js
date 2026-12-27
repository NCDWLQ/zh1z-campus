import * as T from 'three';
const clamp=T.MathUtils.clamp;
// Camera and visual pose only. The host supplies the actor and terrain adapter.
export function thirdPerson(scene,{world,actor,motor}){
 const camera=new T.PerspectiveCamera(58,1,.045,4500);
 const root=actor.root;
 const shadow=new T.Mesh(new T.PlaneGeometry(1.15,.94),new T.ShaderMaterial({
    vertexShader:'varying vec2 tex;void main(){tex=uv;gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.);}',
    fragmentShader:'varying vec2 tex;uniform float alpha;void main(){float r=length(tex-.5);gl_FragColor=vec4(.056,.032,.016,alpha*(1.-smoothstep(.05,.49,r)));}',
    uniforms:{alpha:{value:.48}},transparent:true,depthWrite:false,polygonOffset:true,polygonOffsetFactor:-1
 }));
 shadow.rotation.x=-Math.PI/2;
 shadow.name='足下阴影';
 root.visible=shadow.visible=false;
 scene.add(root,shadow);
 const p=new T.Vector3(),last=p.clone(),origin=p.clone(),boom=p.clone(),ray=p.clone(),side=p.clone();
 const m=motor.state;
 const probes=[[0,0],[-1,-1],[1,-1],[-1,1],[1,1]];
 let bank=0;
 let manualFirst=false,deck=false,deckThird=false,first=false,eyeFov=76;
 let indoorMix=0,sitMix=0,lastSitYaw=0,lastSitForward=.04,easing=false,closeView=false,shoulder=0;
 let state=null,zoom=3.58,phase=0,yaw=0,pace=0,smoothY=0,arm=0,time=0,lit=null;
 function reset(){
    state=null;deck=false;deckThird=false;easing=false;sitMix=0;
    motor.reset();
    root.visible=shadow.visible=false;phase=pace=arm=0
 }
 function view(visit,focus,night,laughSince=null,onPitch=false,kick=null,mount="broom",level="low",sit=null){
    const now=performance.now(),dt=clamp((now-time)/1000,.001,.125);time=now;
    const laughing=laughSince!==null;
    const sitPose=sit?.pose||null;
    const sitW=sit?sit.weight:0;
    const sitLocked=!!sit&&(sit.state==='entering'||sit.state==='seated');
    const sitExiting=!!sit&&sit.state==='exiting';
    if(sit){lastSitYaw=sit.yaw;lastSitForward=sit.hasBackrest?.08:.04}
    p.copy(motor.position);
    const spawn=state!==visit||(!sit&&p.distanceTo(last)>5);
    if(spawn){
       state=visit;last.copy(p);smoothY=p.y;
       yaw=sit?sit.yaw:focus.rotation.y+Math.PI;arm=0;pace=0
    }
    if(lit!==night){lit=night;actor.light(night)}
    const vx=p.x-last.x,vz=p.z-last.z,length=Math.hypot(vx,vz);
    // There can be extra redraws between motor ticks, e.g. for other players.
    const speed=m.riding?m.flightSpeed:length/dt;
    const moving=!sitLocked&&length>.00001;
    if(sitLocked){
       yaw=sit.yaw;
       const dyaw=Math.atan2(Math.sin(sit.yaw-sit.fromYaw),Math.cos(sit.yaw-sit.fromYaw));
       root.rotation.y=sit.state==='seated'?sit.yaw:sit.fromYaw+dyaw*sitW;
       bank=0;pace=0;
       // Lift the hips over the padded front edge before settling.
       const lift=sit.state==='entering'?(sitPose.theater?.23:.03)*Math.sin(sitW*Math.PI):0;
       root.position.set(
          T.MathUtils.lerp(sit.fromX,sit.slotX,sitW),
          T.MathUtils.lerp(sit.fromY,sit.slotY,sitW)+lift,
          T.MathUtils.lerp(sit.fromZ,sit.slotZ,sitW)
       );
       smoothY=root.position.y;
       const groundY=Number.isFinite(sit.groundY)?sit.groundY:world.ground(root.position,.5);
       shadow.position.set(root.position.x,groundY+.028,root.position.z);
       shadow.visible=Math.abs(root.position.y-groundY)<4;
       shadow.material.uniforms.alpha.value=.36/(1+Math.max(0,root.position.y-groundY));
    }else{
       if(kick&&!laughing&&!sitExiting)yaw=focus.rotation.y+Math.PI;
       else if(moving)yaw=Math.atan2(vx,vz);
       else if(visit.guide&&!sitExiting)yaw=focus.rotation.y+Math.PI;
       else if(sitExiting)yaw=sit.yaw;
       const diff=yaw-root.rotation.y;
       root.rotation.y+=Math.atan2(Math.sin(diff),Math.cos(diff))*(spawn?1:1-Math.exp(-dt*19));
       bank=m.riding&&!sitPose?T.MathUtils.lerp(bank,-clamp(Math.sin(diff)*.58,-.38,.38),1-Math.exp(-dt*6)):0;
       phase+=Math.min(length*5.85,dt*19);
       pace=T.MathUtils.lerp(pace,moving?1:0,1-Math.exp(-dt*22));
       if(!moving&&pace<.03)pace=0;
       smoothY=T.MathUtils.lerp(smoothY,p.y,m.air?1:1-Math.exp(-30*dt));
       const surface=m.air?m.floor:world.ground(p,.23);
       const floor=Math.abs(surface-p.y)<.245||m.air?surface:p.y;
       const standY=(!m.air&&!moving&&!visit.guide)?floor:smoothY;
       if(sitExiting){
          const lift=(sitPose.theater?.23:.025)*Math.sin(sitW*Math.PI);
          root.position.set(
             T.MathUtils.lerp(p.x,sit.slotX,sitW),
             T.MathUtils.lerp(standY,sit.slotY,sitW)+lift,
             T.MathUtils.lerp(p.z,sit.slotZ,sitW)
          );
          const groundY=Number.isFinite(sit.groundY)?T.MathUtils.lerp(floor,sit.groundY,sitW):floor;
          shadow.position.set(root.position.x,groundY+.028,root.position.z);
          shadow.visible=Math.abs(root.position.y-groundY)<4;
          shadow.material.uniforms.alpha.value=T.MathUtils.lerp(.55,.36,sitW)/(1+Math.max(0,root.position.y-groundY));
       }else{
          root.position.copy(p);
          root.position.y=standY;
          shadow.position.set(p.x,floor+.028,p.z);
          shadow.visible=p.y-floor<4;
          shadow.material.uniforms.alpha.value=.55/(1+Math.max(0,p.y-floor));
       }
    }
    const ride=m.riding&&!sitPose?{mount,level,night,speed:clamp(speed/21,0,1),time:now/1000,bank,pitch:-m.vy*.029}:null;
    if(sitPose){
       actor.pose(phase,laughing?0:pace,clamp((speed-3)/4,0,1),false,0,0,0,laughing?(now-laughSince)/1000:-1,null,null,sitPose);
    }else{
       actor.pose(phase,laughing?0:pace,clamp((speed-3)/4,0,1),m.air,m.vy,m.landing/motor.config.landingTime,0,
          laughing?(now-laughSince)/1000:-1,kick,ride);
    }
    last.copy(p);
    // The tower landing is surrounded by tall windows above a narrow sill.
    // Use the route's actual top-floor height, with hysteresis at the last step.
    const c=visit.core;
    const onDeck=!ride&&c?.facility==='observatory' &&
       (m.air?m.floor:p.y)>=c.z+(c.n-1)*c.step-(deck ? .52 : .16);
    if(deck!==onDeck&&!manualFirst)eyeFov=76;
    if(!onDeck)deckThird=false;
    deck=onDeck;
    // The observation deck has its own override. A round trip through both
    // modes at the windows must not change the preference on lower floors.
    const eyes=deck ? !deckThird : manualFirst;
    const changed=first!==eyes;
    first=eyes;
    const aspect=focus.aspect,bearing=focus.rotation.y;
    const inside=!!c;
    const targetMix=inside?1:0;
    indoorMix=spawn?targetMix:T.MathUtils.lerp(indoorMix,targetMix,1-Math.exp(-dt*10));
    if(Math.abs(indoorMix-targetMix)<.002)indoorMix=targetMix;
    const targetSitMix=sitW;
    sitMix=spawn?targetSitMix:T.MathUtils.lerp(sitMix,targetSitMix,1-Math.exp(-dt*10));
    if(Math.abs(sitMix-targetSitMix)<.002)sitMix=targetSitMix;
    // Keep the user's chosen pitch even when a rail or desk clips the boom.
    // Never force a top-down angle to get a clear view of the avatar's feet.
    const pitch=clamp(focus.rotation.x-(first?0:ride?.32:.235-.06*indoorMix),-1.4,first?1.35:.52);
    camera.rotation.set(pitch,bearing,0,'YXZ');
    boom.set(0,0,1).applyQuaternion(camera.quaternion);
    const base=root.position;
    const metrics=actor.sitMetrics||{seatedEyeHeight:.935,seatedPivotHeight:.604,cameraHeightDelta:-.301};
    const headroom=world.ceiling(base,base.y+1.06,.75)-base.y-.08;
    const standEyeY=clamp(headroom,1,1.56);
    const sitHeadroom=sitMix>0?world.ceiling(base,base.y+.45,1.35)-base.y-.08:standEyeY;
    const sitEyeY=clamp(sitHeadroom,.55,metrics.seatedEyeHeight);
    const eyeY=T.MathUtils.lerp(standEyeY,sitEyeY,sitMix);
    const standPivotY=Math.min(standEyeY,.905+.25*indoorMix);
    const sitPivotBase=metrics.seatedPivotHeight??(.905+(metrics.cameraHeightDelta??-.301));
    const sitPivotY=Math.min(sitEyeY,Math.max(.42,sitPivotBase+.16*indoorMix));
    origin.copy(base);
    origin.y+=T.MathUtils.lerp(standPivotY,sitPivotY,sitMix);
    if(sitMix>0){
       // Keep the seated camera pivot slightly forward of any backrest so boom
       // rays originate in open space and retract cleanly against walls/backs.
       const fwdShift=(first?.06:lastSitForward)*sitMix;
       origin.x+=Math.sin(lastSitYaw)*fwdShift;
       origin.z+=Math.cos(lastSitYaw)*fwdShift
    }
    const bird=ride?.mount==='peacock';
    const desired=zoom*(bird?2.11:ride?1.39:1)*(aspect<.9?(bird?1.31:1.16):1)*(1-.29*indoorMix);
    let span=first?0:desired;
    if(!first){
       // A ray at the centre and one at each corner of the near plane. Stop
       // short of the first obstruction, including low ceilings and stair rails.
       const radius=clamp(aspect*.046,.06,.155);
       for(const [x,y] of probes){
          side.set(x*radius,y*.052,0).applyQuaternion(camera.quaternion);
          ray.copy(origin).add(side);
          span=world.distance(ray,boom,span,true)
       }
       if(deck){
          // Glass openings may be wider than all five rays together. Bound
          // the boom by the window stops even when there is no solid pane.
          const {window:north,south,east,west}=c.spots;
          const xStop=boom.x>0?east[0][0]+.30:west[0][0]-.30;
          const zStop=boom.z>0?-south[0][1]+.30:-north[0][1]-.30;
          if(Math.abs(boom.x)>.001)span=Math.min(span,(xStop-origin.x)/boom.x);
          if(Math.abs(boom.z)>.001)span=Math.min(span,(zStop-origin.z)/boom.z)
       }
       if(span<desired)span=Math.max(0,span-.13)
    }
    // Retract before drawing through a wall. Ease back after clearing it,
    // even if the last action was a single drag while standing still.
    if(first||spawn||span<arm)arm=span;
    else arm=T.MathUtils.lerp(arm,span,1-Math.exp(-dt*9));
    if(Math.abs(span-arm)<.006)arm=span;
    const near=1-T.MathUtils.smoothstep(arm,.55,1.42);
    // Raise the pivot toward eye height as the boom collapses. Recheck the
    // shifted path: the new pivot may sit above a handrail or below a beam.
    let reach=arm*(1-near);
    if(near>0){
       origin.y=T.MathUtils.lerp(origin.y,base.y+eyeY,near);
       if(reach>0)reach=Math.max(0,world.distance(origin,boom,reach+.13,true)-.13)
    }
    camera.position.copy(origin).addScaledVector(boom,reach);
    // Shift sideways on the grass. A shifted projection keeps the aim parallel
    // to movement and avoids adding a yaw offset to shots.
    const field=!ride&&!sitPose&&onPitch&&!inside&&!first&&Math.abs(p.x-46)<40&&Math.abs(p.z-200)<60;
    const desiredSide=field?Math.min(1.92,reach*.53,reach*aspect*.43):0;
    shoulder=spawn||changed?desiredSide:T.MathUtils.lerp(shoulder,desiredSide,1-Math.exp(-dt*12));
    if(Math.abs(shoulder-desiredSide)<.005)shoulder=desiredSide;
    let shift=0;
    if(shoulder>0&&reach>1){
       side.set(1,0,0).applyQuaternion(camera.quaternion);
       shift=Math.max(0,world.distance(camera.position,side,shoulder+.14,true)-.14);
       camera.position.addScaledVector(side,shift)
    }
    if(spawn)closeView=reach<1;
    if(reach<.8)closeView=true;
    else if(reach>1.04)closeView=false;
    // When a wall pushes the camera into the train, hide the mount and
    // rider as in first person. Do not let a feather fill the screen.
    root.visible=!closeView&&!(bird&&reach<2.8);
    shadow.visible=shadow.visible&&root.visible;
    const targetFov=first?eyeFov:58+(ride?ride.speed*10:0)+near*18+indoorMix*6*(1-near);
    const fovRate=ride&&!first&&!near?18:13;
    const fov=spawn||changed?targetFov:T.MathUtils.lerp(camera.fov,targetFov,1-Math.exp(-dt*fovRate));
    const finalFov=Math.abs(targetFov-fov)<.05?targetFov:fov;
    if(camera.fov!==finalFov||camera.aspect!==aspect){
       camera.aspect=aspect;camera.fov=finalFov;camera.updateProjectionMatrix()
    }
    if(shift){
       camera.setViewOffset(aspect,1,-shift/((reach+2.2)*2*Math.tan(camera.fov*Math.PI/360)),0,aspect,1)
    }else if(camera.view?.enabled)camera.clearViewOffset();
    easing=arm!==span||camera.fov!==targetFov||indoorMix!==targetMix||sitMix!==targetSitMix||shoulder!==desiredSide;
    return camera
 }
 return {world,shadow,motor,reset,jump:motor.jump,view,m,root,camera,setAppearance:actor.setAppearance,
    get first(){return first},
    get cameraMoving(){return easing},
    get sitMetrics(){return actor.sitMetrics},
    get character(){return actor.character},
    toggleView(){
       if(deck)deckThird=!deckThird;
       else manualFirst=!manualFirst;
       eyeFov=76
    },
    zoomBy(lines){
       if(first)eyeFov=clamp(eyeFov*Math.exp(lines*.0008),38,90);
       else zoom=clamp(zoom*Math.exp(lines*.0012),1.48,6.8)
    },
    front(focus){
      if(first){focus.rotation.y+=Math.PI;return}
      const relative=Math.cos(focus.rotation.y-root.rotation.y);
      focus.rotation.y=root.rotation.y+(relative>.5?Math.PI:0);
      focus.rotation.x=.08
    },
    settling:()=>m.air||m.landing>0||pace>.03
 }
}
