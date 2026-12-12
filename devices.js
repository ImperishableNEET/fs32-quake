'use strict';

// Field Copy 043 video, controller and tone-generator I/O. All addresses here
// are byte offsets within the device or draw-bank aperture supplied by the bus.
(() => {
 const width = 320;
 const height = 240;
 const pixels = width * height;
 const indexedHeight = 200;
 const indexedRows = Uint16Array.from({length:height}, (_, y) =>
  Math.floor((y + .5) * indexedHeight / height) * width);
 const waveforms = ['square', 'triangle', 'sawtooth', 'sine'];
 const buttons = new Map();
 for (const [bit, keys] of [
  [0, ['arrowup', 'w']], [1, ['arrowdown', 's']], [2, ['arrowleft', 'a']], [3, ['arrowright', 'd']],
  [4, ['e']], [5, [' ', 'space']], [6, ['f']], [7, ['enter', 'escape']], [8, ['shift', 'shiftleft', 'shiftright']],
  [9, ['q']], [10, ['r']], [11, ['m']], [12, ['z']], [13, ['x']]
 ]) {
  for (const key of keys) buttons.set(key, 1 << bit);
 }

 // Pack the native-order ImageData word once per palette entry.
 const littleEndian = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;
 const palette = new Uint32Array(32768);
 for (let color = 0; color < palette.length; color++) {
  const r = (color >> 10) & 31, g = (color >> 5) & 31, b = color & 31;
  const red = (r << 3) | (r >> 2), green = (g << 3) | (g >> 2), blue = (b << 3) | (b >> 2);
  palette[color] = littleEndian ? (0xff000000 | blue << 16 | green << 8 | red)
                                : (red << 24 | green << 16 | blue << 8 | 0xff);
 }

 // This class is also compiled into the cartridge audio context's worklet.
 class FieldRoom {
  constructor(rate){
   this.rate=rate;this.ram=new Int16Array(4096);
   this.cursor=this.phase=this.sum=this.count=this.damped=0;
   this.left=this.right=0;this.ramp=128;this.pending=null;
  }
  configure(taps,mix){
   this.tapL=Math.max(1,taps&4095);this.tapR=Math.max(1,(taps>>>12)&4095);
   this.feedback=Math.min(96,mix>>>8&255);this.wet=mix&255;
  }
  change(taps,mix){
   // Register writes arriving in the same worklet quantum coalesce.
   this.pending=[taps,mix];
  }
  render(input,left,right){
   for(let i=0;i<left.length;i++){
    this.sum+=input?input[i]:0;this.count++;
    this.phase+=16000;
    if(this.phase>=this.rate){
     this.phase-=this.rate;
     if(this.pending){
      if(--this.ramp<=0){
       this.ramp=0;this.configure(...this.pending);this.pending=null;
      }
     }else if(this.ramp<128)this.ramp++;
     const near=this.ram[(this.cursor-this.tapL)&4095],far=this.ram[(this.cursor-this.tapR)&4095];
     this.left=Math.trunc((near*3+this.left)/4);
     this.right=Math.trunc((far+this.right)/2);
     this.damped=Math.trunc((this.damped+Math.trunc((this.left+this.right)/2))/2);
     const sample=Math.round(this.sum/this.count*32768)+Math.trunc(this.damped*this.feedback/256);
     this.ram[this.cursor]=Math.min(32767,Math.max(-32768,sample));
     this.cursor=(this.cursor+1)&4095;this.sum=this.count=0;
    }
    const gain=this.wet*this.ramp/1073741824;
    left[i]=this.left*gain;right[i]=this.right*gain*.75;
   }
  }
 }

 // Stereo tone stage. Three signed bands use Q2.6 gains and 24-bit history.
 class FieldMixer {
  constructor(rate,gains){
   this.low=new Int32Array(2);this.upper=new Int32Array(2);this.envelope=new Int32Array(2);
   this.bassPole=Math.round(32768*(1-Math.exp(-2*Math.PI*185/rate)));
   this.highPole=Math.round(32768*(1-Math.exp(-2*Math.PI*1850/rate)));
   this.attack=Math.max(1,Math.round(.008*rate));this.release=Math.max(1,Math.round(.031*rate));
   this.configure(gains);
  }
  configure(gains){this.gains=[gains&255,gains>>8&255,gains>>16&255]}
  render(input,output,limit=true){
   const [bass,mid,high]=this.gains;
   for(let c=0;c<2;c++){
    const src=input[c]||input[0],dst=output[c];
    let low=this.low[c],upper=this.upper[c],envelope=this.envelope[c];
    for(let i=0;i<dst.length;i++){
     const x=Math.round(Math.max(-4,Math.min(4,src?src[i]:0))*2097152);
     low+=Math.trunc((x-low)*this.bassPole/32768);
     upper+=Math.trunc((x-upper)*this.highPole/32768);
     const treble=x-upper,energy=Math.abs(treble);
     // Only the excess at the very front of a bright attack drives the accent.
     const edge=Math.max(0,energy-2*envelope-1024)*Math.sign(treble);
     envelope+=Math.trunc((energy-envelope)/(energy>envelope?this.attack:this.release));
     let y=Math.trunc((low*bass+(upper-low)*mid+treble*high+edge*Math.max(0,high-64))/64);
     // Reserve a quarter scale for loud transients using a two-slope limiter.
     const magnitude=Math.abs(y);
     if(limit&&magnitude>1572864)y=Math.sign(y)*Math.min(2097151,1572864+((magnitude-1572864)>>1));
     dst[i]=y/2097152;
    }
    this.low[c]=low;this.upper[c]=upper;this.envelope[c]=envelope;
   }
  }
 }

 function installMixProcessor(){
  class MixProcessor extends AudioWorkletProcessor {
   constructor(options){
    super();this.mix=new FieldMixer(sampleRate,options.processorOptions.gains);
    this.port.onmessage=e=>this.mix.configure(e.data);
   }
   process([input],[output]){this.mix.render(input,output);return true}
  }
  registerProcessor('fs32-mix',MixProcessor);
 }

 // Browser backend for the cartridge voice registers. The dry path and its
 // separately placed early return share one source.
 function fieldSpatialVoice(context,source,dryBus,reflectionBus=dryBus){
  const filter=context.createBiquadFilter(),direct=context.createStereoPanner();
  const nyquist=context.sampleRate/2;
  filter.type='lowpass';filter.Q.value=-3;filter.frequency.value=nyquist;
  source.connect(filter).connect(direct).connect(dryBus);
  let reflection,closed=false,delaySeconds=0,deadline,timer;
  const previous=new Map();
  const clamp=(value,low,high)=>Math.min(high,Math.max(low,value));
  const quantizePan=value=>Math.round(clamp(value,-1,1)*127)/127;
  const cutoff=value=>{
   const q=Math.round(clamp(value,0,1)*255)/255;
   return q===1?nyquist:Math.min(nyquist,620*2**(q*5));
  };
  function setParam(param,value,immediate,time=.026){
   if(!immediate&&previous.get(param)===value)return;
   previous.set(param,value);
   if(immediate){param.cancelScheduledValues(context.currentTime);param.setValueAtTime(value,context.currentTime);}
   else param.setTargetAtTime(value,context.currentTime,time);
  }
  function disconnect(){
   if(closed)return;
   closed=true;clearTimeout(timer);context.removeEventListener('statechange',drain);
   source.disconnect(filter);filter.disconnect();direct.disconnect();
   if(reflection)for(const node of Object.values(reflection))node.disconnect();
  }
  function drain(){
   const remaining=deadline-context.currentTime;
   if(remaining<=0||context.state==='closed'){disconnect();return;}
   if(context.state==='running')timer=setTimeout(drain,Math.ceil(remaining*1000));
   else context.addEventListener('statechange',drain,{once:true});
  }
  return {
   set({pan=0,brightness=1,send=0,reflectionPan=pan,reflectionDelay=.047,reflectionBrightness=.5},immediate=false){
    if(closed)return;
    setParam(filter.frequency,cutoff(brightness),immediate);
    setParam(direct.pan,quantizePan(pan),immediate);
    const sendLevel=Math.round(clamp(send,0,.25)*256)/256;
    const firstReflection=!reflection&&sendLevel>0;
    if(firstReflection){
     const delay=context.createDelay(.22),damping=context.createBiquadFilter();
     const pan=context.createStereoPanner(),level=context.createGain();
     damping.type='lowpass';damping.Q.value=-3;level.gain.value=0;
     filter.connect(delay).connect(damping).connect(pan).connect(level).connect(reflectionBus);
     reflection={delay,damping,pan,level};
    }
    if(reflection){
     delaySeconds=Math.round(clamp(reflectionDelay,.012,.2)*16000)/16000;
     const latch=immediate||firstReflection;
     setParam(reflection.delay.delayTime,delaySeconds,latch,.055);
     setParam(reflection.damping.frequency,cutoff(reflectionBrightness),latch);
     setParam(reflection.pan.pan,quantizePan(reflectionPan),latch);
     setParam(reflection.level.gain,sendLevel,immediate);
    }
   },
   finish(){
    if(closed||deadline!==undefined)return;
    if(!reflection){disconnect();return;}
    deadline=context.currentTime+delaySeconds+.07;
    drain();
   },
   disconnect
  };
 }

 // A short, feed-forward stereo return per stem. SRAM holds Q1.15 samples.
 // Most of each reply stays on the input side, retaining directional cues.
 class FieldStereoReply {
  constructor(rate,nearMs,farMs){
   this.near=Math.round(rate*nearMs/1000);
   this.far=Math.round(rate*farMs/1000);
   const size=2**Math.ceil(Math.log2(this.far+1));
   this.left=new Int16Array(size);this.right=new Int16Array(size);
   this.mask=size-1;this.cursor=0;this.level=0;this.target=0;
   this.slew=1/Math.max(1,Math.round(rate*.018));
   this.clock=Math.round(rate*.093);this.remaining=this.clock;this.side=0;
  }
  configure(level){
   if(!Number.isFinite(level))return;
   const target=Math.round(Math.max(0,Math.min(.25,level))*256)/256;
   if(!this.target&&target){
    this.left.fill(0);this.right.fill(0);
    this.remaining=this.clock;this.side=0;
   }
   this.target=target;
  }
  render([left,right]){
   if(!this.target&&!this.level)return;
   const l=this.left,r=this.right,{mask,near,far}=this;
   let {cursor,level,remaining,side}=this;
   for(let i=0;i<left.length;i++){
    level+=Math.max(-this.slew,Math.min(this.slew,this.target-level));
    side+=Math.max(-this.slew,Math.min(this.slew,(remaining>0?1:-1)-side));
    if(--remaining<=-this.clock)remaining=this.clock;
    const a=(cursor-near)&mask,b=(cursor-far)&mask;
    const x=left[i],y=right[i],gain=level/32768;
    left[i]=x+(l[a]*.67+r[b]*(.21+.08*side))*gain;
    right[i]=y+(r[a]*.67+l[b]*(.21-.08*side))*gain;
    l[cursor]=Math.max(-32768,Math.min(32767,Math.round(x*32768)));
    r[cursor]=Math.max(-32768,Math.min(32767,Math.round(y*32768)));
    cursor=(cursor+1)&mask;
   }
   this.cursor=cursor;this.level=level;this.remaining=remaining;this.side=side;
  }
 }

 // Two stereo tone strips feed one fixed-point output limiter. Report sample
 // maxima over the entire meter interval, including single-sample transients.
 function installStemProcessor(){
  class StemProcessor extends AudioWorkletProcessor {
   constructor(options){
    super();
    const gains=options.processorOptions.gains;
    this.tones=[new FieldMixer(sampleRate,gains),new FieldMixer(sampleRate,gains)];
    this.replies=[new FieldStereoReply(sampleRate,72,107),new FieldStereoReply(sampleRate,33,57)];
    this.strips=[[],[]];this.peaks=new Float32Array(4);this.frames=0;
    this.port.onmessage=({data})=>{
     if(typeof data==='number')this.tones[0].configure(data);
     else this.replies.forEach((reply,i)=>reply.configure(data[i]));
    };
   }
   process(inputs,[out]){
    const size=out[0].length;
    for(let s=0;s<2;s++){
     const strip=this.strips[s];
     if(strip[0]?.length!==size){strip[0]=new Float32Array(size);strip[1]=new Float32Array(size)}
     this.tones[s].render(inputs[s],strip,false);
     this.replies[s].render(strip);
    }
    for(let c=0;c<2;c++){
     const a=this.strips[0][c],b=this.strips[1][c],dst=out[c];
     let music=this.peaks[c],effects=this.peaks[c+2];
     for(let i=0;i<size;i++){
      music=Math.max(music,Math.abs(a[i]));effects=Math.max(effects,Math.abs(b[i]));
      const sum=a[i]+b[i],mag=Math.abs(sum);
      dst[i]=mag<=.75?sum:Math.sign(sum)*Math.min(2097151/2097152,.75+Math.floor((mag-.75)*1048576)/2097152);
     }
     this.peaks[c]=music;this.peaks[c+2]=effects;
    }
    this.frames+=size;
    if(this.frames>=sampleRate/30){
     this.port.postMessage(this.peaks);this.peaks.fill(0);this.frames=0;
    }
    return true;
   }
  }
  registerProcessor('fs32-stems',StemProcessor);
 }

 const stemModules=new WeakMap();
 function loadStemModule(context){
  if(!stemModules.has(context)){
   const source=FieldMixer.toString()+';'+FieldStereoReply.toString()+';('+installStemProcessor.toString()+')();';
   const url=URL.createObjectURL(new Blob([source],{type:'text/javascript'}));
   stemModules.set(context,context.audioWorklet.addModule(url).finally(()=>URL.revokeObjectURL(url)));
  }
  return stemModules.get(context);
 }

 function installRoomProcessor(){
  class RoomProcessor extends AudioWorkletProcessor {
   constructor(options){
    super();this.room=new FieldRoom(sampleRate);
    this.room.configure(...options.processorOptions);
    this.port.onmessage=e=>this.room.change(...e.data);
   }
   process([input],[[left,right]]){
    this.room.render(input[0],left,right);return true;
   }
  }
  registerProcessor('fs32-room',RoomProcessor);
 }

 class FieldDevices {
  constructor(canvas, options = {}) {
   this.canvas = canvas;
   if (!canvas.hasAttribute('width')) canvas.width = width;
   if (!canvas.hasAttribute('height')) canvas.height = height;
   this.output = canvas.getContext('2d', { alpha: false });
   this.nativeFrame = canvas.ownerDocument.createElement('canvas');
   this.nativeFrame.width = width;
   this.nativeFrame.height = height;
   this.nativeContext = this.nativeFrame.getContext('2d', { alpha: false });
   this.image = this.nativeContext.createImageData(width, height);
   this.rgba = new Uint32Array(this.image.data.buffer);
   this.banks = [new Uint16Array(pixels), new Uint16Array(pixels)];
   // Indexed mode reuses the first 64,000 bytes of each physical bank.
   this.indices = this.banks.map(bank => new Uint8Array(bank.buffer, 0, width * indexedHeight));
   this.sheets=this.banks.flatMap(bank=>[0,64000].map(offset=>new Uint8Array(bank.buffer,offset,64000)));
   this.surfaceTags=new Uint8Array(width*height/4);
   this.shadeIndices=Uint8Array.from({length:256},(_,i)=>i);
   this.shadeRGB=Uint16Array.from({length:32},(_,i)=>i*0x421);
   this.spanFrom=0;this.spanTo=0;this.spanInk=0;this.spanCount=0;
   this.roomTaps=1|(1<<12);this.roomMix=0;this.roomNode=null;
   this.stemTrims=0x01000100;this.stemPeaks=new Uint16Array(4);this.cartridgeMixer=null;
   this.stemNodes=[];this.mixGains=0x404040;this.mixNode=null;
   this.videoMode = 0;
   this.edgeDouble = false;
   this.scrollEnabled = false;
   this.loupeEnabled = false;
   this.loupeCenter = (120 << 16) | 160;
   this.loupeTile = new Uint32Array(48 * 48);
   this.loupeSpans = Uint8Array.from({length:96}, (_,y) =>
    Math.floor(Math.sqrt(48*48-(y-47.5)**2)+.5));
   this.scrollIndex = 0;
   this.scrollLines = new Int16Array(height);
   this.scrollScratch = new Uint32Array(width);
   // Three 256-byte transfer RAMs between the pixel mux and the DAC.
   this.transfer = Uint32Array.from({length:256}, (_,i)=>i*0x010101);
   this.transferIndex = 0;
   this.transferEnabled = false;
   this.mappedColors = new Uint32Array(256);
   this.rails = new Uint32Array(96);
   this.colorIndex = 0;
   this.colors = new Uint32Array(256);
   this.colors.fill(palette[0]);
   this.drawBank = 0;
   this.frontBank = 0;
   this.integerScale = options.integerScale !== false;
   this.smoothing = options.smoothing === true;
   this.pad = 0;
   this.pressed = new Set();
   this.audio = null;
   this.disposed = false;
   this.voices = Array.from({ length: 2 }, () => ({ hz: 0, control: 0, oscillator: null, gain: null }));
  }

  // 320x240 RGB555. The first of the two pixels is the low halfword.
  readVRAM(offset) {
   if ((offset & 3) || offset < 0 || offset >= pixels * 2) return 0;
   if (this.videoMode) {
    const b = this.indices[this.drawBank];
    if (offset >= b.length) return 0;
    return (b[offset] | b[offset+1]<<8 | b[offset+2]<<16 | b[offset+3]<<24) >>> 0;
   }
   const bank = this.banks[this.drawBank], index = offset >>> 1;
   return (bank[index] | bank[index + 1] << 16) >>> 0;
  }

  writeVRAM(offset, value) {
   if ((offset & 3) || offset < 0 || offset >= pixels * 2) return;
   if (this.videoMode) {
    const b = this.indices[this.drawBank];
    if (offset >= b.length) return;
    b[offset]=value; b[offset+1]=value>>>8; b[offset+2]=value>>>16; b[offset+3]=value>>>24; return;
   }
   const bank = this.banks[this.drawBank], index = offset >>> 1;
   bank[index] = value & 0x7fff;
   bank[index + 1] = (value >>> 16) & 0x7fff;
  }

  setColor(i, r, g, b) {
   this.colors[i] = littleEndian ? (0xff000000 | b<<16 | g<<8 | r)
                                : (r<<24 | g<<16 | b<<8 | 255);
  }

  tagSpan(to,length,tag) {
   const y=to>>>16&255,x=to<<16>>16;
   const first=Math.max(0,x),last=Math.min(width,x+(length&511));
   if(y>=height||last<=first)return 0;
   for(let i=y*width+first,end=y*width+last;i<end;i++){
    const shift=(i&3)*2;
    this.surfaceTags[i>>2]=(this.surfaceTags[i>>2]&~(3<<shift))|((tag&3)<<shift);
   }
   return last-first;
  }

  shadeEntry(index,value,direct=false) {
   if(direct)this.shadeRGB[index&31]=value&32767;
   else this.shadeIndices[index&255]=value&255;
  }

  shadeSpan(to,length,acceptMask,direct=false) {
   const rows=direct?height:indexedHeight,pages=direct?this.banks:this.sheets;
   const target=pages[to>>>24&3],y=to>>>16&255,x=to<<16>>16;
   if(!target||y>=rows)return 0;
   const first=Math.max(0,x),last=Math.min(width,x+(length&511)),lut=this.shadeRGB;
   let written=0;
   for(let i=y*width+first,end=y*width+last;i<end;i++){
    const tag=(this.surfaceTags[i>>2]>>((i&3)*2))&3;
    if(!(acceptMask&(1<<tag)))continue;
    const v=target[i];
    target[i]=direct?(lut[v>>10&31]&0x7c00)|(lut[v>>5&31]&0x3e0)|(lut[v&31]&31):this.shadeIndices[v];
    written++;
   }
   return written;
  }

  taggedSpan(op,from,to,length,ink,acceptMask,direct=false) {
   return this.span(op,from,to,length,ink,direct,acceptMask&15);
  }

  // Clip source and destination together. Coordinates pack page, row and signed X.
  span(op, from, to, length, ink, direct=false, mask=null) {
   const pages=direct?this.banks:this.sheets, rows=direct?height:indexedHeight;
   const dstPage=to>>>24&3, srcPage=from>>>24&3;
   const dy=to>>>16&255, sy=from>>>16&255, dx=to<<16>>16, sx=from<<16>>16;
   const copy=op===2 || op===3;
   if(op<0 || op>3 || dstPage>=pages.length || dy>=rows ||
      (copy && (srcPage>=pages.length || sy>=rows)))return 0;
   const first=Math.max(0,-dx,copy?-sx:0);
   const last=Math.min(length&511,width-dx,copy?width-sx:width);
   if(first>=last)return 0;
   const count=last-first, toAt=dy*width+dx+first, fromAt=sy*width+sx+first;
   const target=pages[dstPage], source=pages[srcPage];
   ink&=direct?32767:255;
   if(mask!==null){
    const reverse=copy&&source===target&&toAt>fromAt&&toAt<fromAt+count;
    let written=0;
    for(let n=0;n<count;n++){
     const i=reverse?count-1-n:n,dst=toAt+i;
     const tag=(this.surfaceTags[dst>>2]>>((dst&3)*2))&3;
     if(!(mask&(1<<tag)))continue;
     const value=copy?source[fromAt+i]:ink;
     if(op===3&&value===ink)continue;
     target[dst]=op===1?target[dst]|value:value;
     written++;
    }
    return written;
   }
   if(op===0)target.fill(ink,toAt,toAt+count);
   else if(op===1)for(let i=0;i<count;i++)target[toAt+i]|=ink;
   else if(op===2){
    if(source===target)target.copyWithin(toAt,fromAt,fromAt+count);
    else if(count<=32)for(let i=0;i<count;i++)target[toAt+i]=source[fromAt+i];
    else target.set(source.subarray(fromAt,fromAt+count),toAt);
   }else if(source===target&&toAt>fromAt&&toAt<fromAt+count){
    for(let i=count-1;i>=0;i--){
     const v=source[fromAt+i];
     if(v!==ink)target[toAt+i]=v;
    }
   }else{
    for(let i=0;i<count;i++){
     const v=source[fromAt+i];
     if(v!==ink)target[toAt+i]=v;
    }
   }
   return count;
  }

  // SDK bulk transfer. Snapshot both WASM views before the next game tick.
  indexedFrame(indices, rgb) {
   const resident=Number.isInteger(indices) && indices>=0 && indices<4;
   if ((!resident && indices.length !== width * indexedHeight) || rgb.length !== 768) throw Error('Expected 320x200 indexed display');
   this.videoMode = 1;
   this.drawBank = resident ? indices>>1 : 1-this.frontBank;
   if(!resident)this.indices[this.drawBank].set(indices);
   for (let i=0, j=0; i<256; i++, j+=3) this.setColor(i, rgb[j], rgb[j+1], rgb[j+2]);
   this.flip(resident?this.sheets[indices]:null);
   return this.nativeFrame;
  }

  // Build only three 32-entry rails for direct color, or remap the 256
  // active CLUT entries. Raw VRAM and palette readback never see the effect.
  mapColor(r,g,b) {
   const t=this.transfer;
   r=t[r]>>>16; g=t[g]>>>8&255; b=t[b]&255;
   return littleEndian ? (0xff000000|b<<16|g<<8|r) : (r<<24|g<<16|b<<8|255);
  }

  flip(sheet=null) {
   this.frontBank = this.drawBank;
   const bank = this.banks[this.frontBank], rgba = this.rgba;
   if (this.videoMode) {
    const src = sheet || this.indices[this.frontBank], colors = this.transferEnabled ? this.mappedColors : this.colors;
    if(this.transferEnabled) for(let i=0;i<256;i++){
     const c=this.colors[i];
     colors[i]=littleEndian ? this.mapColor(c&255,c>>>8&255,c>>>16&255)
                            : this.mapColor(c>>>24,c>>>16&255,c>>>8&255);
    }
    // Center-sampled 5:6 line repeat preserves the 4:3 display aperture.
    for (let y=0, dst=0; y<height; y++, dst+=width) {
     const row = indexedRows[y];
     if (y && row === indexedRows[y-1]) rgba.copyWithin(dst, dst-width, dst);
     else for (let x=0; x<width; x++) rgba[dst+x] = colors[src[row+x]];
    }
   } else if(this.transferEnabled) {
    const rails=this.rails;
    for(let i=0;i<32;i++){
     const v=(i<<3)|(i>>2),c=this.mapColor(v,v,v);
     rails[i]=c&0xff0000ff;
     rails[32+i]=c&(littleEndian?0xff00:0xff0000);
     rails[64+i]=c&(littleEndian?0xff0000:0xff00);
    }
    for(let i=0;i<pixels;i++){
     const c=bank[i];
     rgba[i]=rails[c>>10&31]|rails[32+(c>>5&31)]|rails[64+(c&31)];
    }
   } else {
    for (let i = 0; i < pixels; i++) rgba[i] = palette[bank[i] & 0x7fff];
   }
   if (this.scrollEnabled) this.scrollScanout();
   if (this.loupeEnabled) this.drawLoupe();
   const scale=this.edgeDouble ? 2 : 1;
   if (this.nativeFrame.width!==width*scale || this.nativeFrame.height!==height*scale) {
    this.nativeFrame.width=width*scale;
    this.nativeFrame.height=height*scale;
   }
   if (this.edgeDouble) this.doubleLines();
   else this.nativeContext.putImageData(this.image, 0, 0);
   if (!this.canvas.hidden) this.present();
  }

  // Rotate each displayed row in place, after indexed-mode aspect correction.
  scrollScanout() {
   for (let y=0; y<height; y++) {
    let shift=this.scrollLines[y]%width;
    if (!shift) continue;
    if (shift<0) shift+=width;
    const row=y*width;
    this.scrollScratch.set(this.rgba.subarray(row+width-shift,row+width),0);
    this.rgba.copyWithin(row+shift,row,row+width-shift);
    this.rgba.set(this.scrollScratch.subarray(0,shift),row);
   }
  }

  // Snapshot the central 48-square tile before overwriting its aperture.
  // DAC words here represent pixel codes already passed through the transfer RAM.
  drawLoupe() {
   const cx=this.loupeCenter&511, cy=this.loupeCenter>>>16;
   for(let y=0;y<48;y++){
    const row=Math.min(height-1,Math.max(0,cy-24+y))*width;
    for(let x=0;x<48;x++)
     this.loupeTile[y*48+x]=this.rgba[row+Math.min(width-1,Math.max(0,cx-24+x))];
   }
   for(let y=0;y<96;y++){
    const dy=cy-48+y;
    if(dy<0||dy>=height)continue;
    const span=this.loupeSpans[y], tileRow=(y>>1)*48;
    for(let x=Math.max(-span,-cx);x<Math.min(span,width-cx);x++)
     this.rgba[dy*width+cx+x]=this.loupeTile[tileRow+((x+48)>>1)];
   }
  }

  // Two line delays and the four nearest neighbours steer four output muxes.
  // Matching adjacent neighbours can carry an existing diagonal across a
  // quadrant. Opposite matches protect vertical strokes and checkerboards.
  doubleLines() {
   if (!this.doubleImage) {
    this.doubleImage = this.nativeContext.createImageData(2*width, 2*height);
    this.doubleWords = new Uint32Array(this.doubleImage.data.buffer);
    this.doublePrevious = new Uint32Array(width*height);
    this.doubleDirtyRows = new Uint8Array(height);
    this.doubleDirtyRows.fill(1);
   }
   const input = this.rgba, output = this.doubleWords, stride = width*2;
   const previous=this.doublePrevious, dirty=this.doubleDirtyRows;
   // Each output row depends on three source rows, including optical effects.
   for(let y=0, start=0;y<height;y++,start+=width){
    const end=start+width;
    let pixel=start;
    while(pixel<end && input[pixel]===previous[pixel])pixel++;
    if(pixel<end){
     dirty.fill(1,Math.max(0,y-1),Math.min(height,y+2));
    }
   }
   previous.set(input);
   for (let y=0; y<height; y++) {
    if(!dirty[y])continue;
    const row=y*width, above=y ? row-width : row, below=y+1<height ? row+width : row;
    // The horizontal taps move with the pixel clock. At each end of the
    // line, clamp the missing neighbour to the edge pixel.
    let left=input[row], center=left;
    for (let x=0, dst=y*2*stride; x<width; x++, dst+=2) {
     const right=x+1<width ? input[row+x+1] : center;
     const top=input[above+x], bottom=input[below+x];
     if (left!==right && top!==bottom) {
      output[dst]=left===top ? left : center;
      output[dst+1]=right===top ? right : center;
      output[dst+stride]=left===bottom ? left : center;
      output[dst+stride+1]=right===bottom ? right : center;
     } else {
      output[dst]=output[dst+1]=output[dst+stride]=output[dst+stride+1]=center;
     }
     left=center;
     center=right;
    }
   }
   dirty.fill(0);
   this.nativeContext.putImageData(this.doubleImage, 0, 0);
  }

  // Re-present the latched image after a panel resize, without another guest flip.
  present() {
   const w = this.canvas.width, h = this.canvas.height;
   const fit = Math.min(w / width, h / height);
   if (fit <= 0) return;
   const scale = this.integerScale && fit >= 1 ? Math.floor(fit) : fit;
   const dw = Math.round(width * scale), dh = Math.round(height * scale);
   const ctx = this.output;
   ctx.imageSmoothingEnabled = this.smoothing;
   if (dw !== w || dh !== h) {
    ctx.fillStyle = '#080b10';
    ctx.fillRect(0, 0, w, h);
   }
   ctx.drawImage(this.nativeFrame, Math.floor((w - dw) / 2), Math.floor((h - dh) / 2), dw, dh);
  }

  setKey(key, down) {
   let id = String(key).toLowerCase();
   if (/^key[a-z]$/.test(id)) id = id.slice(3);
   const mask = buttons.get(id);
   if (!mask) return false;
   if (down) {
    this.pressed.add(id);
    this.pad |= mask;
   } else {
    this.pressed.delete(id);
    this.pad = 0;
    for (const active of this.pressed) this.pad |= buttons.get(active);
   }
   return true;
  }

  clearKeys() {
   this.pressed.clear();
   this.pad = 0;
  }

  // Call directly from a host gesture. Register writes never open an audio device.
  async enableAudio() {
   if (this.disposed) return false;
   if (!this.audio) {
    const Audio = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!Audio) return false;
    this.audio = new Audio();
    for (const voice of this.voices) {
     voice.oscillator = this.audio.createOscillator();
     voice.gain = this.audio.createGain();
     voice.gain.gain.value = 0;
     voice.oscillator.connect(voice.gain).connect(this.audio.destination);
     voice.oscillator.start();
     this.updateVoice(voice);
    }
   }
   if (this.audio.state === 'suspended') await this.audio.resume();
   return this.audio?.state === 'running';
  }

  // One cartridge supplies one effects bus. Dry audio is available immediately.
  roomBus(context,master){
   const input=context.createGain();input.connect(master);
   if(!context.audioWorklet)return input;
   const source=FieldRoom.toString()+';('+installRoomProcessor.toString()+')();';
   const url=URL.createObjectURL(new Blob([source],{type:'text/javascript'}));
   context.audioWorklet.addModule(url).then(()=>{
    if(this.disposed)return;
    const node=new AudioWorkletNode(context,'fs32-room',{channelCount:1,channelCountMode:'explicit',
     outputChannelCount:[2],processorOptions:[this.roomTaps,this.roomMix]});
    input.connect(node).connect(master);this.roomNode=node;
   }).catch(error=>console.warn('FS32 room return unavailable',error)).finally(()=>URL.revokeObjectURL(url));
   return input;
  }

  audioMixer(context,master,profile='flat'){
   const tones={flat:0x404040,arcade:0x5c306f,field:0x493954};
   const initial=tones[profile]??tones.flat;
   let musicTone=initial,node,reply=[0,0];
   const music=context.createGain(),effects=context.createGain();
   const dry=context.createGain();dry.connect(master);
   music.connect(dry);effects.connect(dry);
   const peaks=new Float32Array(4);
   const primary=!this.cartridgeMixer;
   if(primary){
    music.gain.value=(this.stemTrims&65535)/256;effects.gain.value=(this.stemTrims>>>16)/256;
   }
   const ready=context.audioWorklet?loadStemModule(context).then(()=>{
    if(this.disposed)return false;
    node=new AudioWorkletNode(context,'fs32-stems',{numberOfInputs:2,numberOfOutputs:1,
     channelCount:2,channelCountMode:'explicit',outputChannelCount:[2],processorOptions:{gains:initial}});
    if(musicTone!==initial)node.port.postMessage(musicTone);
    if(reply.some(Boolean))node.port.postMessage(reply);
    node.port.onmessage=e=>{
     for(let i=0;i<4;i++){
      peaks[i]=Math.max(peaks[i],e.data[i]);
      if(primary)this.stemPeaks[i]=Math.max(this.stemPeaks[i],Math.min(65535,Math.round(e.data[i]*4096)));
     }
    };
    node.onprocessorerror=()=>{node.disconnect();dry.gain.value=1};
    music.connect(node,0,0);effects.connect(node,0,1);node.connect(master);
    dry.gain.value=0;
    this.stemNodes.push(node,dry);
    return true;
   }).catch(error=>{console.warn('FS32 stem mixer unavailable',error);return false}):Promise.resolve(false);
   function trim(input,value){
    if(Number.isFinite(value))input.gain.setTargetAtTime(Math.round(Math.max(0,Math.min(2,value))*256)/256,context.currentTime,.003);
   }
   const device=this;
   const mixer={music,effects,ready,
    setTrims(m,e){
     trim(music,m);trim(effects,e);
     if(primary){
      const old=device.stemTrims;
      const quantize=(n,previous)=>Number.isFinite(n)?Math.round(Math.max(0,Math.min(2,n))*256):previous;
      device.stemTrims=quantize(m,old&65535)|(quantize(e,old>>>16)<<16);
     }
    },
    setMusicProfile(name){if(Object.hasOwn(tones,name)){musicTone=tones[name];node?.port.postMessage(musicTone)}},
    setStereoReply(music,effects){reply=[music,effects];node?.port.postMessage(reply)},
    readPeaks(){
     const reading={music:[peaks[0],peaks[1]],effects:[peaks[2],peaks[3]]};
     peaks.fill(0);return reading;
    }
   };
   if(primary)this.cartridgeMixer=mixer;
   return mixer;
  }

  mixBus(context,master){
   const input=context.createGain(),dry=context.createGain();input.connect(dry).connect(master);
   if(!context.audioWorklet)return input;
   const source=FieldMixer.toString()+';('+installMixProcessor.toString()+')();';
   const url=URL.createObjectURL(new Blob([source],{type:'text/javascript'}));
   context.audioWorklet.addModule(url).then(()=>{
    if(this.disposed)return;
    const node=new AudioWorkletNode(context,'fs32-mix',{channelCount:2,channelCountMode:'explicit',
     outputChannelCount:[2],processorOptions:{gains:this.mixGains}});
    const wet=context.createGain(),now=context.currentTime;
    wet.gain.setValueAtTime(0,now);wet.gain.linearRampToValueAtTime(1,now+.018);
    dry.gain.setValueAtTime(1,now);dry.gain.linearRampToValueAtTime(0,now+.018);
    input.connect(node).connect(wet).connect(master);this.mixNode=node;
    node.onprocessorerror=()=>{wet.gain.value=0;dry.gain.cancelScheduledValues(0);dry.gain.value=1};
   }).catch(error=>console.warn('FS32 tone stage unavailable',error)).finally(()=>URL.revokeObjectURL(url));
   return input;
  }

  updateVoice(voice) {
   if (!voice.oscillator) return;
   const time = this.audio.currentTime;
   voice.oscillator.type = waveforms[(voice.control >>> 8) & 3];
   voice.oscillator.frequency.setValueAtTime(Math.min(voice.hz, this.audio.sampleRate / 2), time);
   const level = (voice.control >>> 31) && voice.hz ? (voice.control & 0xff) / 255 : 0;
   voice.gain.gain.setTargetAtTime(level * .09, time, .003);
  }

  read(offset) {
   switch (offset) {
    case 0x170: return this.spanFrom;
    case 0x174: return this.spanTo;
    case 0x178: return this.spanInk;
    case 0x17c: return this.spanCount;
    case 0x100: return this.drawBank;
    case 0x104: return this.frontBank;
    case 0x108: return this.pad;
    case 0x15c: return this.stemTrims;
    case 0x160: case 0x164: {
     // Stereo Q4.12 maxima, held until that bus is read.
     const i=(offset-0x160)/2;
     const packed=(this.stemPeaks[i]|(this.stemPeaks[i+1]<<16))>>>0;
     this.stemPeaks[i]=this.stemPeaks[i+1]=0;
     return packed;
    }
    case 0x158: return this.mixGains;
    case 0x150: return this.roomTaps;
    case 0x154: return this.roomMix;
    case 0x148: return Number(this.loupeEnabled);
    case 0x14c: return this.loupeCenter;
    case 0x13c: return Number(this.scrollEnabled);
    case 0x140: return this.scrollIndex;
    case 0x144: return this.scrollLines[this.scrollIndex] & 0x1ff;
    case 0x138: return Number(this.edgeDouble);
    case 0x12c: return Number(this.transferEnabled);
    case 0x130: return this.transferIndex;
    case 0x134: return this.transfer[this.transferIndex];
    case 0x120: return this.videoMode;
    case 0x124: return this.colorIndex;
    case 0x128: {
     const c = this.colors[this.colorIndex];
     return littleEndian ? ((c & 255)<<16 | (c & 0xff00) | (c>>>16 & 255)) : c>>>8;
    }
    case 0x110: return this.voices[0].hz;
    case 0x114: return this.voices[0].control;
    case 0x118: return this.voices[1].hz;
    case 0x11c: return this.voices[1].control;
    default: return 0;
   }
  }

  write(offset, value) {
   switch (offset) {
    case 0x170: this.spanFrom=value>>>0;break;
    case 0x174: this.spanTo=value>>>0;break;
    case 0x178: this.spanInk=value&0x7fff;break;
    case 0x17c:
     this.spanCount=this.span((value>>>12)&7,this.spanFrom,this.spanTo,value&511,this.spanInk,!!(value&0x8000));
     break;
    case 0x184: this.spanCount=this.tagSpan(this.spanTo,value&511,(value>>>12)&3);break;
    case 0x188: this.spanCount=this.taggedSpan((value>>>12)&7,this.spanFrom,this.spanTo,value&511,this.spanInk,value>>>16,!!(value&0x8000));break;
    case 0x18c: this.shadeEntry(value>>>16,value,!!(value&0x80000000));break;
    case 0x190: this.spanCount=this.shadeSpan(this.spanTo,value&511,value>>>16&15,!!(value&0x8000));break;
    case 0x180: {
     const sheet=value&3;
     this.videoMode=1;this.drawBank=sheet>>1;this.flip(this.sheets[sheet]);break;
    }
    case 0x100: this.drawBank = value & 1; break;
    case 0x104: this.flip(); break;
    case 0x10c:
     if (this.videoMode) this.indices[this.drawBank].fill(value);
     else this.banks[this.drawBank].fill(value & 0x7fff);
     break;
    case 0x15c: {
     const m=Math.min(512,value&65535),e=Math.min(512,value>>>16);
     this.stemTrims=m|(e<<16);this.cartridgeMixer?.setTrims(m/256,e/256);break;
    }
    case 0x158:
     this.mixGains=value&0xffffff;this.mixNode?.port.postMessage(this.mixGains);break;
    case 0x150: case 0x154:
     if(offset===0x150)this.roomTaps=value&0xffffff;
     else this.roomMix=(Math.min(96,value>>>8&255)<<8)|(value&255);
     this.roomNode?.port.postMessage([this.roomTaps,this.roomMix]);break;
    case 0x148: this.loupeEnabled=!!(value&1); break;
    case 0x14c: this.loupeCenter=value&0xff01ff; break;
    case 0x13c: this.scrollEnabled=!!(value&1); break;
    case 0x140: this.scrollIndex=(value>>>0)%height; break;
    case 0x144:
     this.scrollLines[this.scrollIndex]=value<<23>>23;
     this.scrollIndex=(this.scrollIndex+1)%height;
     break;
    case 0x138: this.edgeDouble=!!(value&1); break;
    case 0x12c: this.transferEnabled = !!(value&1); break;
    case 0x130: this.transferIndex = value&255; break;
    case 0x134:
     this.transfer[this.transferIndex]=value&0xffffff;
     this.transferIndex=(this.transferIndex+1)&255;
     break;
    case 0x120: this.videoMode = value & 1; break;
    case 0x124: this.colorIndex = value & 255; break;
    case 0x128:
     this.setColor(this.colorIndex, value>>>16 & 255, value>>>8 & 255, value & 255);
     this.colorIndex = (this.colorIndex + 1) & 255;
     break;
    case 0x110: case 0x114: case 0x118: case 0x11c: {
     const voice = this.voices[(offset - 0x110) >> 3];
     if (offset & 4) voice.control = value >>> 0;
     else voice.hz = value & 0xffff;
     this.updateVoice(voice);
     break;
    }
   }
  }

  dispose() {
   this.disposed = true;
   this.clearKeys();
   for(const node of this.stemNodes)node.disconnect();
   this.roomNode?.disconnect();this.mixNode?.disconnect();
   for (const voice of this.voices) {
    if (voice.oscillator) {
     voice.oscillator.stop();
     voice.oscillator.disconnect();
     voice.gain.disconnect();
     voice.oscillator = voice.gain = null;
    }
   }
   const audio = this.audio;
   this.audio = null;
   return audio && audio.state !== 'closed' ? audio.close() : Promise.resolve();
  }
 }

 globalThis.FieldDevices = FieldDevices;
 globalThis.FieldSpatialVoice = fieldSpatialVoice;
 if(typeof module!=='undefined'&&module.exports)module.exports={FieldRoom,FieldMixer,FieldStereoReply,fieldSpatialVoice};
})();
