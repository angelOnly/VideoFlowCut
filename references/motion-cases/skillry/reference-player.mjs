const el=(tag,text='')=>{const node=document.createElement(tag);node.textContent=text;return node;};

/** 播放位置和交接区间分开保存，切换媒体只转换原片坐标。 */
export function appendReferencePlayer(parent,{id,kind,clip,video:source,offset,startMs,endMs,poster,detail}) {
  const params=new URLSearchParams(location.search);
  const linked=kind==='creative' ? params.get('card')===id : params.get('mechanism')===id;
  const first=Number(params.get('startMs')),last=Number(params.get('endMs'));
  let selection=linked && params.has('startMs') && params.has('endMs') && Number.isFinite(first) && Number.isFinite(last) && first>=0 && last>first
    ? {startMs:first,endMs:last} : {startMs,endMs};
  let full=!clip || selection.startMs<offset || selection.endMs>endMs;
  const section=el('section');section.className='mechanism-clip';
  const video=el('video');video.controls=true;video.playsInline=true;video.preload='metadata';video.muted=true;video.poster=poster||'';
  video.setAttribute('aria-label',id+' 参考视频');
  let pendingPosition,sourceFps,sourceFrameCount,playbackReceiptAvailable;
  const sourceSeconds=()=>pendingPosition===undefined?video.currentTime+(full?0:offset/1000):pendingPosition/1000;
  const currentMs=()=>Math.max(0,Math.round(sourceSeconds()*1000));
  const status=el('p'),notice=el('p');notice.setAttribute('role','status');
  const reportFailure=reason=>{const error=video.error;notice.textContent=`视频无法播放。地址：${video.currentSrc||video.src}；媒体错误：${error?.code??'无'} ${error?.message||''}；播放原因：${reason||'未提供'}；加载状态：readyState=${video.readyState} networkState=${video.networkState}`;};
  const selectedFingerprint=linked?params.get('source_sha256'):null;
  let infoRequest;
  const referenceInfo=()=>infoRequest??=(async()=>{
    try {
      const url=new URL('../api/library/reference-info',import.meta.url);url.search=new URLSearchParams({kind,id}).toString();
      const response=await fetch(url);if(!response.ok)return null;
      return await response.json();
    } catch {return null;}
  })();
  const fingerprint=async()=> (await referenceInfo())?.source_sha256??null;
  if(selectedFingerprint)void fingerprint().then(actual=>{if(actual&&actual!==selectedFingerprint)notice.textContent='资料库已变化，请重新读卡后再确认参考范围。';});
  const update=()=>{status.textContent=`原片选段 ${(selection.startMs/1000).toFixed(3)}–${(selection.endMs/1000).toFixed(3)} 秒（${selection.startMs}–${selection.endMs} 毫秒，左闭右开）；当前位置 ${(currentMs()/1000).toFixed(3)} 秒${sourceFps?` · 源帧 F${sourceFrame()}`:''}`;};
  const sourceButton=el('button');sourceButton.type='button';
  const applyPosition=at=>{
    video.currentTime=Math.max(0,Math.min(video.duration,(at-(full?0:offset))/1000));
    update();
  };
  video.addEventListener('loadedmetadata',()=>{
    const at=pendingPosition;pendingPosition=undefined;
    video.playbackRate=Number(speed.value);
    if(at!==undefined)applyPosition(at);
  });
  const setSource=(useFull,at)=>{
    full=useFull;pendingPosition=at;
    sourceButton.textContent=full&&clip?'切回切片':'查看完整原片';
    sourceButton.disabled=!clip;
    video.src=full?source:clip;
    update();
  };
  const seek=at=>{
    video.pause();
    if(!full&&(at<offset||at>=endMs)){setSource(true,at);return;}
    if(pendingPosition!==undefined||video.readyState===0){pendingPosition=at;update();return;}
    applyPosition(at);
  };
  const sourceFrame=()=>Math.min(sourceFrameCount-1,Math.floor(sourceSeconds()*sourceFps+1e-6));
  sourceButton.addEventListener('click',()=>{
    let at=sourceSeconds()*1000;
    if(full&&(at<offset||at>=endMs)){
      if(!playbackReceiptAvailable){notice.textContent='当前位置超出切片范围。';return;}
      at=offset;notice.textContent='当前位置超出切片范围，已回到切片起点。';
    }
    if(full&&loop.checked&&(selection.startMs<offset||selection.endMs>endMs)){loop.checked=false;notice.textContent='选段超出切片，已关闭循环。';}
    setSource(!full,at);
  });
  video.addEventListener('play',()=>{for(const other of document.querySelectorAll('video'))if(other!==video)other.pause();});
  const controls=el('div');controls.className='clip-controls';
  const speedLabel=el('label','播放速度 '),speed=el('select');speed.setAttribute('aria-label',id+' 播放速度');
  for(const value of [0.25,0.5,1])speed.append(new Option(value===1?'原速':value+' 倍速',String(value)));
  speed.value='1';speed.addEventListener('change',()=>{video.playbackRate=Number(speed.value);});speedLabel.append(speed);
  const loopLabel=el('label'),loop=el('input');loop.type='checkbox';loopLabel.append(loop,' 循环选段');
  const mark=(label,isStart)=>{const button=el('button',label);button.type='button';button.addEventListener('click',()=>{
    const value=currentMs();
    if(isStart ? value>=selection.endMs : value<=selection.startMs){notice.textContent='选段终点必须晚于起点。';return;}
    selection=isStart?{...selection,startMs:value}:{...selection,endMs:value};notice.textContent='选段已更新；拖动播放位置不会修改选段。';update();
  });return button;};
  const jumpForm=(label,handler)=>{
    const form=el('form'),input=el('input'),button=el('button','跳转');
    input.setAttribute('aria-label',label);input.placeholder=label;input.required=true;
    form.append(input,button);form.addEventListener('submit',event=>{event.preventDefault();handler(input.value.trim());});
    return {form,input,button};
  };
  const time=jumpForm('毫秒或 时:分:秒',value=>{
    const parts=value.split(':');
    const at=/^\d+(?:\.\d+)?$/.test(value)?Number(value)
      :/^\d+(?::[0-5]?\d){1,2}(?:\.\d+)?$/.test(value)?parts.reduce((sum,part)=>sum*60+Number(part),0)*1000:NaN;
    if(Number.isFinite(at))seek(at);else notice.textContent='请输入毫秒或分:秒、时:分:秒。';
  });
  // 取目标帧内部的位置，避免小数帧率换算时落回上一帧边界。
  const seekFrame=frame=>seek((Math.max(0,Math.min(frame,sourceFrameCount-1))+0.5)*1000/sourceFps);
  const frames=jumpForm('原片源帧号',value=>{
    if(/^\d+$/.test(value)&&Number.isSafeInteger(Number(value)))seekFrame(Number(value));
    else notice.textContent='请输入非负整数帧号。';
  });
  const frameButtons=[[-1,'前一帧'],[1,'后一帧']].map(([step,label])=>{
    const button=el('button',label);button.type='button';
    button.addEventListener('click',()=>seekFrame(sourceFrame()+step));return button;
  });
  const frameControls=[frames.input,frames.button,...frameButtons];
  for(const control of frameControls)control.disabled=true;
  const enableFrameControls=()=>void referenceInfo().then(info=>{
    if(selectedFingerprint&&info?.source_sha256!==selectedFingerprint)return;
    if(info?.playbackReceiptAvailable && !playbackReceiptAvailable){
      playbackReceiptAvailable=true;
      addPlaybackReceiptControls();
    }
    if(sourceFps||!Number.isFinite(info?.source_fps)||info.source_fps<=0||!Number.isSafeInteger(info.source_frame_count)||info.source_frame_count<1)return;
    sourceFps=info.source_fps;sourceFrameCount=info.source_frame_count;
    for(const control of frameControls)control.disabled=false;
    update();
  });
  if(linked)enableFrameControls();
  else {
    section.addEventListener('pointerenter',enableFrameControls,{once:true});
    section.addEventListener('focusin',enableFrameControls,{once:true});
  }
  const copy=el('button','复制当前选段');copy.type='button';copy.addEventListener('click',async()=>{
    const actualFingerprint=await fingerprint();
    if(selectedFingerprint&&actualFingerprint&&selectedFingerprint!==actualFingerprint){notice.textContent='资料库已变化，请重新读卡后再复制选段。';return;}
    const source_sha256=actualFingerprint??selectedFingerprint;
    if(!source_sha256){notice.textContent='未取得资料库指纹，请通过读卡工具打开此卡后复制选段。';return;}
    const url=new URL(kind==='creative'?'creative.html':detail,location.href);
    if(kind==='creative')url.searchParams.set('card',id);
    url.searchParams.set('source_sha256',source_sha256);
    url.searchParams.set('startMs',String(selection.startMs));url.searchParams.set('endMs',String(selection.endMs));
    const value={kind,id,source_sha256,range:selection,preview_url:url.href};
    try{await navigator.clipboard.writeText(JSON.stringify(value));notice.textContent=actualFingerprint?'选段和复看链接已复制。':'选段已复制；当前页面无法核对库版本，请重新读卡确认。';}
    catch{notice.textContent=`复制失败，请手动复制链接：${url.href}`;}
  });
  // 正式运行时与独立浏览均可读同一资料库；观看记录控制由当前服务能力启用。
  function addPlaybackReceiptControls(){
    let watching, record;
    const playSelection=el('button','原速播放选段');
    const copyPlayback=el('button','复制观看记录');
    const audioLabel=el('label','启用原声');
    const audioToggle=el('input');audioToggle.type='checkbox';audioToggle.checked=!video.muted;
    audioToggle.addEventListener('change',()=>{video.muted=!audioToggle.checked;if(audioToggle.checked&&video.volume===0)video.volume=1;});
    audioLabel.prepend(audioToggle);
    playSelection.type=copyPlayback.type='button';
    copyPlayback.disabled=true;
    const finish=async()=>{
      // 文件时长与毫秒选段仅在自然结束时允许一毫秒舍入。
      const endToleranceMs=video.ended?1:0;
      if(!watching?.started || video.seeking || video.playbackRate!==1 || sourceSeconds()*1000+endToleranceMs<watching.range.endMs)return;
      const attempt=watching;
      const audioEnabled=attempt.audioEnabled&&!video.muted&&video.volume>0;
      watching=undefined;
      video.pause();
      const sourceSha256=await fingerprint();
      if(!sourceSha256 || selectedFingerprint&&sourceSha256!==selectedFingerprint){
        notice.textContent='请重新读卡确认库版本后原速复看。';
        return;
      }
      try{
        const response=await fetch(new URL('../api/library/reference-playbacks',import.meta.url),{
          method:'POST',headers:{'Content-Type':'application/json'},
          body:JSON.stringify({referenceId:id,sourceSha256,...attempt.range,
            browser:{playbackRate:1,audioEnabled}})
        });
        if(!response.ok)throw new Error(`HTTP ${response.status}`);
        record={...(await response.json()),sourceSha256,range:attempt.range};
        copyPlayback.disabled=false;
        notice.textContent=`已完成原速选段播放。观看记录：${record.evidenceRef}`;
      }catch(error){notice.textContent=`观看记录保存失败，请检查工作台连接后重新播放。${error.message}`;}
    };
    playSelection.addEventListener('click',()=>{
      watching=undefined;
      record=undefined;
      copyPlayback.disabled=true;
      loop.checked=false;
      speed.value='1';
      video.playbackRate=1;
      if(!full&&(selection.startMs<offset||selection.endMs>endMs))setSource(true,selection.startMs);
      else seek(selection.startMs);
      watching={range:selection,started:false,audioEnabled:!video.muted&&video.volume>0};
      void video.play().catch(error=>{watching=undefined;reportFailure(error.message);});
    });
    video.addEventListener('playing',()=>{
      if(watching && !watching.started && Math.abs(sourceSeconds()*1000-watching.range.startMs)<=30)watching.started=true;
    });
    // 音量状态仅描述浏览器配置，不能证明媒体有音轨或观察者实际听到。
    video.addEventListener('volumechange',()=>{
      audioToggle.checked=!video.muted&&video.volume>0;
      if(watching&&!audioToggle.checked)watching.audioEnabled=false;
    });
    // 跳转和变速中断本遍连续观看。选段和原片坐标继续由播放器管理。
    const interrupt=()=>{if(watching?.started)watching=undefined;};
    video.addEventListener('seeking',interrupt);
    video.addEventListener('emptied',interrupt);
    video.addEventListener('ratechange',()=>{if(video.playbackRate!==1)interrupt();});
    video.addEventListener('pause',()=>{if(video.paused)interrupt();});
    video.addEventListener('timeupdate',()=>void finish());
    video.addEventListener('ended',()=>void finish());
    copyPlayback.addEventListener('click',async()=>{
      if(!record)return;
      try{await navigator.clipboard.writeText(JSON.stringify(record));notice.textContent=`已复制观看记录：${record.evidenceRef}`;}
      catch{notice.textContent=`请手动复制观看记录编号：${record.evidenceRef}`;}
    });
    controls.append(playSelection,audioLabel,copyPlayback);
  }
  video.addEventListener('timeupdate',()=>{
    if(loop.checked && !video.paused && currentMs()>=selection.endMs){video.currentTime=Math.max(0,(selection.startMs-(full?0:offset))/1000);}
    update();
  });
  loop.addEventListener('change',()=>{if(loop.checked&&!full&&(selection.startMs<offset||selection.endMs>endMs))setSource(true,selection.startMs);});
  video.addEventListener('ended',()=>{if(loop.checked){video.currentTime=Math.max(0,(selection.startMs-(full?0:offset))/1000);void video.play().catch(error=>reportFailure(`${error.name}: ${error.message}`));}});
  video.addEventListener('error',()=>reportFailure('媒体加载或解码失败'));
  controls.append(time.form,frames.form,...frameButtons,speedLabel,loopLabel,sourceButton,mark('设当前位置为起点',true),mark('设当前位置为终点',false),copy);
  section.append(video,controls,status,notice);parent.append(section);setSource(full,selection.startMs);return true;
}
