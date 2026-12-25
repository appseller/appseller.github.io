/* AppLo shared APK reader: metadata + REAL launcher icon extraction.
   Used by index.html (public upload) and admin.html (bulk import).
   Icon priority: manifest android:icon / android:roundIcon resolved through
   resources.arsc (ALL density configs), adaptive-icon XML composited
   (background + foreground) on canvas, else highest-density raster,
   else ic_launcher resource/file fallback. Never invents an icon. */
function dvOf(bytes){return new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);}
function parseStringPool(bytes,off){
  var dv=dvOf(bytes),strings=[];
  try{
    var headerSize=dv.getUint16(off+2,true);
    var count=dv.getUint32(off+8,true);
    var flags=dv.getUint32(off+16,true);
    var stringsStart=dv.getUint32(off+20,true);
    var utf8=(flags&0x100)!==0;
    for(var i=0;i<count;i++){
      var p=off+stringsStart+dv.getUint32(off+headerSize+i*4,true);
      var s="";
      if(utf8){
        var l1=bytes[p++]; if(l1&0x80)p++;
        var l2=bytes[p++]; if(l2&0x80){l2=((l2&0x7f)<<8)|bytes[p++];}
        s=new TextDecoder("utf-8").decode(bytes.subarray(p,p+l2));
      }else{
        var len=dv.getUint16(p,true);p+=2;
        if(len&0x8000){len=((len&0x7fff)<<16)|dv.getUint16(p,true);p+=2;}
        var codes=[];
        for(var j=0;j<len;j++)codes.push(dv.getUint16(p+j*2,true));
        s=String.fromCharCode.apply(null,codes);
      }
      strings.push(s);
    }
  }catch(e){}
  return strings;
}
/* resources.arsc -> {values:{id:[{s}|{ref}|{color}]}, names:{id:"type/name"}}.
   Keeps EVERY config value (densities, anydpi-v26 XML, ...) instead of
   letting the last config overwrite the rest. */
function parseArsc(bytes){
  var values={},names={},dv=dvOf(bytes);
  function add(id,v){
    var a=values[id]||(values[id]=[]);
    for(var i=0;i<a.length;i++)if(JSON.stringify(a[i])===JSON.stringify(v))return;
    a.push(v);
  }
  try{
    var off=dv.getUint16(2,true),globalStrings=[],end=bytes.length;
    while(off+8<=end){
      var type=dv.getUint16(off,true),hs=dv.getUint16(off+2,true),size=dv.getUint32(off+4,true);
      if(size<8)break;
      if(type===0x0001&&!globalStrings.length){globalStrings=parseStringPool(bytes,off);}
      else if(type===0x0200){ /* package */
        var pkgId=dv.getUint32(off+8,true);
        var typeStrings=[],keyStrings=[];
        try{
          var tsOff=dv.getUint32(off+268,true),ksOff=dv.getUint32(off+276,true);
          if(tsOff)typeStrings=parseStringPool(bytes,off+tsOff);
          if(ksOff)keyStrings=parseStringPool(bytes,off+ksOff);
        }catch(e){}
        var p=off+hs,pend=off+size;
        while(p+8<=pend){
          var t2=dv.getUint16(p,true),hs2=dv.getUint16(p+2,true),sz2=dv.getUint32(p+4,true);
          if(sz2<8)break;
          if(t2===0x0201){ /* type chunk (one config) */
            var typeId=bytes[p+8];
            var density=0;
            try{density=dv.getUint16(p+20+14,true);}catch(e){} /* ResTable_config.density */
            var entryCount=dv.getUint32(p+12,true);
            var entriesStart=dv.getUint32(p+16,true);
            for(var i=0;i<entryCount;i++){
              var eo=dv.getUint32(p+hs2+i*4,true);
              if(eo===0xffffffff)continue;
              var ep=p+entriesStart+eo;
              if(ep+16>pend)continue;
              var eflags=dv.getUint16(ep+2,true);
              if(eflags&0x0001)continue; /* complex/bag */
              var keyIdx=dv.getUint32(ep+4,true);
              var dtype=bytes[ep+11];
              var data=dv.getUint32(ep+12,true);
              var resId=((pkgId<<24)|(typeId<<16)|i)>>>0;
              if(typeStrings[typeId-1]&&keyStrings[keyIdx]&&!names[resId])
                names[resId]=typeStrings[typeId-1]+"/"+keyStrings[keyIdx];
              if(dtype===0x03&&globalStrings[data]!==undefined)add(resId,{s:globalStrings[data],density:density});
              else if(dtype===0x01)add(resId,{ref:data>>>0});
              else if(dtype>=0x1c&&dtype<=0x1f)add(resId,{color:data>>>0});
            }
          }
          p+=sz2;
        }
      }
      off+=size;
    }
  }catch(e){}
  return {values:values,names:names};
}
function resolveResAll(arsc,id,depth,seen){
  depth=depth||0;seen=seen||{};
  if(!id||depth>6||seen[id])return [];
  seen[id]=1;
  var out=[],vals=(arsc&&arsc.values[id>>>0])||[];
  var FRAMEWORK_COLORS={0x0106000a:0xffffffff,0x0106000b:0xff000000,0x0106000c:0xff000000,0x0106000d:0xffffffff,0x0106000e:0x00000000};
  if(!vals.length&&FRAMEWORK_COLORS[id>>>0]!==undefined)return [{color:FRAMEWORK_COLORS[id>>>0]}];
  vals.forEach(function(v){
    if(v.s!==undefined)out.push({s:v.s,density:v.density||0});
    else if(v.color!==undefined)out.push({color:v.color});
    else if(v.ref)out=out.concat(resolveResAll(arsc,v.ref,depth+1,seen));
  });
  return out;
}
function resolveRes(arsc,id){
  var all=resolveResAll(arsc,id);
  for(var i=0;i<all.length;i++)if(all[i].s)return all[i].s;
  return "";
}
/* Generic binary Android XML -> element tree [{name,attrs,children}] */
function parseAxml(bytes,arsc){
  var dv=dvOf(bytes),strings=[],roots=[],stack=[];
  var off=dv.getUint16(2,true);
  while(off+8<=bytes.length){
    var type=dv.getUint16(off,true),size=dv.getUint32(off+4,true);
    if(size<8)break;
    if(type===0x0001){strings=parseStringPool(bytes,off);}
    else if(type===0x0102){ /* start element */
      var elName=strings[dv.getUint32(off+20,true)]||"";
      var attrStart=dv.getUint16(off+24,true),attrSize=dv.getUint16(off+26,true),attrCount=dv.getUint16(off+28,true);
      var attrs={};
      for(var i=0;i<attrCount;i++){
        var ap=off+16+attrStart+i*attrSize;
        var aName=strings[dv.getUint32(ap+4,true)]||"";
        var raw=dv.getUint32(ap+8,true);
        var dtype=bytes[ap+15];
        var data=dv.getUint32(ap+16,true);
        var val="";
        if(dtype===0x03)val=strings[data]||"";
        else if(raw!==0xffffffff&&strings[raw]!==undefined)val=strings[raw];
        else if(dtype===0x10||dtype===0x11)val=String(data);
        else if(dtype===0x04){var f=new DataView(new ArrayBuffer(4));f.setUint32(0,data);val=String(f.getFloat32(0));}
        else if(dtype===0x01&&arsc)val=resolveRes(arsc,data);
        else if(dtype>=0x1c&&dtype<=0x1f)val="#"+("00000000"+(data>>>0).toString(16)).slice(-8);
        attrs[aName]={value:val,type:dtype,data:data>>>0};
      }
      var el={name:elName,attrs:attrs,children:[]};
      if(stack.length)stack[stack.length-1].children.push(el);else roots.push(el);
      stack.push(el);
    }
    else if(type===0x0103){stack.pop();}
    off+=size;
  }
  return roots;
}
function parseManifest(bytes,arsc){
  var info={package:"",versionName:"",versionCode:"",label:"",iconRef:0,roundIconRef:0,permissions:[]};
  var roots=parseAxml(bytes,arsc);
  (function walk(el){
    var attrs=el.attrs;
    if(el.name==="manifest"){
      if(attrs["package"])info.package=attrs["package"].value;
      if(attrs["versionName"])info.versionName=attrs["versionName"].value;
      if(attrs["versionCode"])info.versionCode=attrs["versionCode"].value||String(attrs["versionCode"].data);
    }else if(el.name==="uses-permission"||el.name==="uses-permission-sdk-23"){
      if(attrs["name"]&&attrs["name"].value)info.permissions.push(attrs["name"].value.replace("android.permission.",""));
    }else if(el.name==="application"){
      if(attrs["label"])info.label=attrs["label"].value;
      if(attrs["icon"]&&attrs["icon"].type===0x01)info.iconRef=attrs["icon"].data;
      if(attrs["roundIcon"]&&attrs["roundIcon"].type===0x01)info.roundIconRef=attrs["roundIcon"].data;
    }
    el.children.forEach(walk);
  })(roots[0]||{name:"",attrs:{},children:[]});
  return info;
}
function prettyName(pkg,fileName){
  var base="";
  if(pkg){var parts=pkg.split(".");base=parts[parts.length-1];if(/^(app|android|main)$/i.test(base)&&parts.length>1)base=parts[parts.length-2];}
  if(!base||base.length<2)base=(fileName||"App").replace(/\.apk$/i,"");
  base=base.replace(/[-_]+/g," ").replace(/([a-z])([A-Z])/g,"$1 $2");
  return base.split(" ").map(function(w){return w?w.charAt(0).toUpperCase()+w.slice(1):w;}).join(" ").trim()||"App";
}
function guessCategory(name,pkg){
  var s=(name+" "+pkg).toLowerCase();
  if(/quran|islam|muslim|prayer|adhan|azan|masjid|dua|hadith|noor|mihrab|ramadan/.test(s))return "Islamic";
  if(/game|puzzle|dungeon|racing|shooter|battle|quest|2048|chess|snake|runner|adventure/.test(s))return "Games";
  if(/video|player|vlc|movie|stream|youtube|newpipe|music|audio/.test(s))return "Video";
  if(/chat|messenger|social|mastodon|element|telegram|whatsapp|matrix/.test(s))return "Social";
  if(/learn|school|quiz|anki|wiki|education|study|dictionary|book|facts/.test(s))return "Education";
  return "Tools";
}
function blobToDataUrl(blob,type){
  return new Promise(function(res){
    var r=new FileReader();r.onload=function(){res(r.result);};r.onerror=function(){res("");};
    r.readAsDataURL(new Blob([blob],{type:type}));
  });
}
function densityScore(path){
  var s=0;
  if(/xxxhdpi/i.test(path))s+=640;else if(/xxhdpi/i.test(path))s+=480;
  else if(/xhdpi/i.test(path))s+=320;else if(/hdpi/i.test(path))s+=240;
  else if(/mdpi/i.test(path))s+=160;else if(/ldpi/i.test(path))s+=120;
  else if(/nodpi|anydpi/i.test(path))s+=10;
  if(/mipmap/i.test(path))s+=5;
  return s;
}
function colorCss(c){
  c=c>>>0;
  var a=((c>>24)&255)/255,r=(c>>16)&255,g=(c>>8)&255,b=c&255;
  return "rgba("+r+","+g+","+b+","+a+")";
}
function attrColor(attr,arsc){
  if(!attr)return "";
  if(attr.type>=0x1c&&attr.type<=0x1f)return colorCss(attr.data);
  if(attr.type===0x01){
    var all=resolveResAll(arsc,attr.data);
    for(var i=0;i<all.length;i++)if(all[i].color!==undefined)return colorCss(all[i].color);
  }
  if(/^#[0-9a-f]{6,8}$/i.test(attr.value||"")){
    var h=attr.value.slice(1);
    if(h.length===6)return "#"+h;
    return colorCss(parseInt(h,16));
  }
  return "";
}
function loadImageFromBlob(blob){
  return new Promise(function(res){
    var url=URL.createObjectURL(blob),img=new Image();
    img.onload=function(){URL.revokeObjectURL(url);res(img);};
    img.onerror=function(){URL.revokeObjectURL(url);res(null);};
    img.src=url;
  });
}
/* Draw a resolved drawable (raster / color / vector / layer-list / inset /
   bitmap / selector / shape / adaptive-icon) into ctx rect x,y,w,h. */
async function drawDrawableValue(ctx,zip,arsc,val,x,y,w,h,depth){
  depth=depth||0; if(depth>6)return false;
  if(val.color!==undefined){ctx.fillStyle=colorCss(val.color);ctx.fillRect(x,y,w,h);return true;}
  var path=val.s; if(!path||!zip.files[path])return false;
  if(/\.(png|webp|jpg|jpeg)$/i.test(path)){
    var blob=await zip.files[path].async("blob");
    var img=await loadImageFromBlob(blob);
    if(!img)return false;
    ctx.drawImage(img,x,y,w,h);
    return true;
  }
  if(/\.xml$/i.test(path)){
    var roots;
    try{roots=parseAxml(new Uint8Array(await zip.files[path].async("arraybuffer")),arsc);}catch(e){return false;}
    if(roots[0])return drawDrawableElement(ctx,zip,arsc,roots[0],x,y,w,h,depth+1);
  }
  return false;
}
async function drawDrawableRef(ctx,zip,arsc,ref,x,y,w,h,depth){
  var vals=resolveResAll(arsc,ref);
  /* prefer an XML (adaptive/vector) value, then highest-density raster */
  var xml=vals.filter(function(v){return v.s&&/\.xml$/i.test(v.s)&&zip.files[v.s];});
  var raster=vals.filter(function(v){return v.s&&/\.(png|webp|jpg|jpeg)$/i.test(v.s)&&zip.files[v.s];})
    .sort(function(a,b){return ((b.density||0)+densityScore(b.s))-((a.density||0)+densityScore(a.s));});
  var colors=vals.filter(function(v){return v.color!==undefined;});
  var ordered=xml.concat(raster,colors);
  for(var i=0;i<ordered.length;i++){
    if(await drawDrawableValue(ctx,zip,arsc,ordered[i],x,y,w,h,depth))return true;
  }
  return false;
}
async function drawLayerChild(ctx,zip,arsc,el,x,y,w,h,depth){
  /* <background>/<foreground>/<item>/<inset> with drawable attr or nested element */
  var d=el.attrs["drawable"];
  var ix=x,iy=y,iw=w,ih=h;
  function inset(name,total){var a=el.attrs[name];if(!a)return 0;var v=parseFloat(a.value);return isNaN(v)?0:(v/108)*total;}
  ix+=inset("insetLeft",w);iy+=inset("insetTop",h);
  iw-=inset("insetLeft",w)+inset("insetRight",w);
  ih-=inset("insetTop",h)+inset("insetBottom",h);
  if(d){
    if(d.type===0x01)return drawDrawableRef(ctx,zip,arsc,d.data,ix,iy,iw,ih,depth);
    var c=attrColor(d,arsc);
    if(c){ctx.fillStyle=c;ctx.fillRect(ix,iy,iw,ih);return true;}
  }
  for(var i=0;i<el.children.length;i++){
    if(await drawDrawableElement(ctx,zip,arsc,el.children[i],ix,iy,iw,ih,depth))return true;
  }
  return false;
}
async function drawDrawableElement(ctx,zip,arsc,el,x,y,w,h,depth){
  depth=depth||0; if(depth>6||!el)return false;
  var i,ok=false;
  if(el.name==="adaptive-icon"){
    var bg=null,fg=null;
    el.children.forEach(function(c){
      if(c.name==="background")bg=c;
      else if(c.name==="foreground")fg=c;
    });
    if(bg)ok=await drawLayerChild(ctx,zip,arsc,bg,x,y,w,h,depth+1)||ok;
    if(fg)ok=await drawLayerChild(ctx,zip,arsc,fg,x,y,w,h,depth+1)||ok;
    return ok;
  }
  if(el.name==="layer-list"||el.name==="selector"){
    for(i=0;i<el.children.length;i++){
      if(el.name==="selector"&&ok)break;
      ok=await drawLayerChild(ctx,zip,arsc,el.children[i],x,y,w,h,depth+1)||ok;
    }
    return ok;
  }
  if(el.name==="inset")return drawLayerChild(ctx,zip,arsc,el,x,y,w,h,depth+1);
  if(el.name==="bitmap"){
    var src=el.attrs["src"];
    if(src&&src.type===0x01)return drawDrawableRef(ctx,zip,arsc,src.data,x,y,w,h,depth+1);
    return false;
  }
  if(el.name==="shape"){
    var shape=(el.attrs["shape"]||{}).value||"rectangle";
    var solid=null;
    el.children.forEach(function(c){if(c.name==="solid")solid=c;});
    var col=solid?attrColor(solid.attrs["color"],arsc):"";
    if(!col)return false;
    ctx.fillStyle=col;
    if(shape==="oval"){ctx.beginPath();ctx.ellipse(x+w/2,y+h/2,w/2,h/2,0,0,Math.PI*2);ctx.fill();}
    else ctx.fillRect(x,y,w,h);
    return true;
  }
  if(el.name==="vector")return drawVector(ctx,arsc,el,x,y,w,h);
  /* unknown wrapper: try children / drawable attr */
  return drawLayerChild(ctx,zip,arsc,el,x,y,w,h,depth+1);
}
function drawVector(ctx,arsc,el,x,y,w,h){
  try{
    var vw=parseFloat((el.attrs["viewportWidth"]||{}).value)||108;
    var vh=parseFloat((el.attrs["viewportHeight"]||{}).value)||108;
    ctx.save();
    ctx.translate(x,y);ctx.scale(w/vw,h/vh);
    (function walk(node){
      node.children.forEach(function(c){
        if(c.name==="group"){
          ctx.save();
          var px=parseFloat((c.attrs["pivotX"]||{}).value)||0;
          var py=parseFloat((c.attrs["pivotY"]||{}).value)||0;
          var rot=parseFloat((c.attrs["rotation"]||{}).value)||0;
          var sx=parseFloat((c.attrs["scaleX"]||{}).value);if(isNaN(sx))sx=1;
          var sy=parseFloat((c.attrs["scaleY"]||{}).value);if(isNaN(sy))sy=1;
          var tx=parseFloat((c.attrs["translateX"]||{}).value)||0;
          var ty=parseFloat((c.attrs["translateY"]||{}).value)||0;
          ctx.translate(px+tx,py+ty);ctx.rotate(rot*Math.PI/180);ctx.scale(sx,sy);ctx.translate(-px,-py);
          walk(c);ctx.restore();
        }else if(c.name==="path"){
          var d=(c.attrs["pathData"]||{}).value;
          if(!d)return;
          var p;
          try{p=new Path2D(d);}catch(e){return;}
          var fill=attrColor(c.attrs["fillColor"],arsc);
          if(fill&&fill!=="rgba(0,0,0,0)"){
            ctx.fillStyle=fill;
            var ft=(c.attrs["fillType"]||{}).value;
            if(ft==="evenOdd")ctx.fill(p,"evenodd");else ctx.fill(p);
          }
          var stroke=attrColor(c.attrs["strokeColor"],arsc);
          var sw=parseFloat((c.attrs["strokeWidth"]||{}).value);
          if(stroke&&sw>0){ctx.strokeStyle=stroke;ctx.lineWidth=sw;ctx.stroke(p);}
        }
      });
    })(el);
    ctx.restore();
    return true;
  }catch(e){try{ctx.restore();}catch(_){}return false;}
}
/* Candidate icon paths for a manifest icon ref (for testing/reporting). */
function iconCandidates(zip,arsc,ref){
  return resolveResAll(arsc,ref).map(function(v){
    return v.s?v.s:("color:"+colorCss(v.color));
  }).filter(function(p){return p.indexOf("color:")===0||zip.files[p];});
}
async function iconFromRef(zip,arsc,ref){
  if(!ref)return null;
  var vals=resolveResAll(arsc,ref);
  var xmlPaths=vals.filter(function(v){return v.s&&/\.xml$/i.test(v.s)&&zip.files[v.s];}).map(function(v){return v.s;});
  var raster=vals.filter(function(v){return v.s&&/\.(png|webp|jpg|jpeg)$/i.test(v.s)&&zip.files[v.s];})
    .sort(function(a,b){return ((b.density||0)+densityScore(b.s))-((a.density||0)+densityScore(a.s));});
  /* 1) adaptive-icon XML = what modern launchers actually show */
  for(var i=0;i<xmlPaths.length;i++){
    try{
      var roots=parseAxml(new Uint8Array(await zip.files[xmlPaths[i]].async("arraybuffer")),arsc);
      if(roots[0]&&roots[0].name==="adaptive-icon"){
        var canvas=document.createElement("canvas");canvas.width=256;canvas.height=256;
        var ctx=canvas.getContext("2d");
        if(await drawDrawableElement(ctx,zip,arsc,roots[0],0,0,256,256,0)){
          return {data:canvas.toDataURL("image/png"),source:"adaptive icon "+xmlPaths[i]};
        }
      }
    }catch(e){}
  }
  /* 2) highest-density raster, normalized to PNG via canvas */
  for(var j=0;j<raster.length;j++){
    try{
      var blob=await zip.files[raster[j].s].async("blob");
      if(blob.size<100)continue;
      var img=await loadImageFromBlob(blob);
      if(img&&img.width>=24){
        var c2=document.createElement("canvas");c2.width=256;c2.height=256;
        c2.getContext("2d").drawImage(img,0,0,256,256);
        return {data:c2.toDataURL("image/png"),source:"launcher icon "+raster[j].s+" ("+img.width+"x"+img.height+")"};
      }
      var raw=await blobToDataUrl(blob,/\.webp$/i.test(raster[j].s)?"image/webp":"image/png");
      if(raw)return {data:raw,source:"launcher icon "+raster[j].s};
    }catch(e){}
  }
  /* 3) other XML drawable (vector/layer-list) as the icon itself */
  for(var k=0;k<xmlPaths.length;k++){
    try{
      var r2=parseAxml(new Uint8Array(await zip.files[xmlPaths[k]].async("arraybuffer")),arsc);
      if(r2[0]){
        var c3=document.createElement("canvas");c3.width=256;c3.height=256;
        if(await drawDrawableElement(c3.getContext("2d"),zip,arsc,r2[0],0,0,256,256,0)){
          return {data:c3.toDataURL("image/png"),source:"icon drawable "+xmlPaths[k]};
        }
      }
    }catch(e){}
  }
  return null;
}
async function extractApkIcon(zip,arsc,manifest){
  var refs=[manifest.iconRef,manifest.roundIconRef].filter(function(r,i,a){return r&&a.indexOf(r)===i;});
  for(var i=0;i<refs.length;i++){
    var got=await iconFromRef(zip,arsc,refs[i]);
    if(got)return got;
  }
  /* fallback A: resource named ic_launcher / app_icon in arsc */
  var ids=Object.keys(arsc.names||{});
  var wanted=ids.filter(function(id){
    return /^(mipmap|drawable)\/(ic_launcher|ic_launcher_round|app_icon|ic_app|launcher_icon)$/.test(arsc.names[id]);
  }).sort(function(a,b){
    var rank=function(n){return /ic_launcher$/.test(n)?0:/app_icon/.test(n)?1:2;};
    return rank(arsc.names[a])-rank(arsc.names[b]);
  });
  for(var j=0;j<wanted.length;j++){
    var got2=await iconFromRef(zip,arsc,Number(wanted[j]));
    if(got2){got2.source+=" (fallback resource "+arsc.names[wanted[j]]+")";return got2;}
  }
  /* fallback B: exact ic_launcher raster file in the zip */
  var names=Object.keys(zip.files).filter(function(n){
    return /\.(png|webp|jpg|jpeg)$/i.test(n)&&/(^|\/)ic_launcher(_round)?\./i.test(n);
  }).sort(function(a,b){return densityScore(b)-densityScore(a);});
  for(var k=0;k<names.length;k++){
    try{
      var blob=await zip.files[names[k]].async("blob");
      if(blob.size<100)continue;
      var img=await loadImageFromBlob(blob);
      if(img&&img.width>=24){
        var c=document.createElement("canvas");c.width=256;c.height=256;
        c.getContext("2d").drawImage(img,0,0,256,256);
        return {data:c.toDataURL("image/png"),source:"fallback file "+names[k]};
      }
    }catch(e){}
  }
  return null;
}
async function readApkInfo(file){
  var info={package:"",versionName:"",versionCode:"",label:"",iconData:"",iconSource:"",iconWarning:"",name:"",category:"Tools",permissions:[],dangerous:[],sha256:"",valid:false,scanNote:""};
  if(typeof JSZip==="undefined")return info;
  var head=new Uint8Array(await file.slice(0,4).arrayBuffer());
  var magicOk=head[0]===0x50&&head[1]===0x4b;
  var zip=await JSZip.loadAsync(file);
  var names=Object.keys(zip.files);
  var hasManifest=!!zip.files["AndroidManifest.xml"];
  var hasDex=names.some(function(n){return /^classes\d*\.dex$/.test(n);});
  var signed=names.some(function(n){return /^META-INF\//.test(n)&&/\.(RSA|DSA|EC|SF)$/i.test(n);});
  info.valid=magicOk&&hasManifest&&hasDex;
  info.scanNote=(info.valid?"✅ APK structure OK":"❌ Not a valid APK")+" • "+(signed?"Signed":"⚠️ No signature files found");
  try{
    var buf;
    if(file.size<=150*1024*1024){buf=await file.arrayBuffer();}
    else{var mid=Math.floor(file.size/2);var parts=[await file.slice(0,1048576).arrayBuffer(),await file.slice(mid,mid+1048576).arrayBuffer(),await file.slice(file.size-1048576).arrayBuffer()];buf=new Uint8Array(3145728);parts.forEach(function(x,i){buf.set(new Uint8Array(x),i*1048576);});buf=buf.buffer;info.scanNote+=" • SHA-256 of file samples (large file)";}
    var hash=await crypto.subtle.digest("SHA-256",buf);
    info.sha256=Array.from(new Uint8Array(hash)).map(function(b){return b.toString(16).padStart(2,"0");}).join("");
  }catch(e){}
  var arsc={values:{},names:{}};
  if(zip.files["resources.arsc"]){
    try{arsc=parseArsc(new Uint8Array(await zip.files["resources.arsc"].async("arraybuffer")));}catch(e){}
  }
  if(zip.files["AndroidManifest.xml"]){
    try{
      var m=parseManifest(new Uint8Array(await zip.files["AndroidManifest.xml"].async("arraybuffer")),arsc);
      info.package=m.package;info.versionName=m.versionName;info.versionCode=m.versionCode;info.label=m.label;info.permissions=m.permissions||[];
      var icon=await extractApkIcon(zip,arsc,m);
      if(icon){info.iconData=icon.data;info.iconSource=icon.source;}
      else info.iconWarning="⚠️ Could not read the real launcher icon from this APK. Please choose the icon image manually below — no placeholder will be used as the app logo.";
    }catch(e){
      info.iconWarning="⚠️ Could not read the real launcher icon from this APK. Please choose the icon image manually below — no placeholder will be used as the app logo.";
    }
  }
  var DANGER=["SEND_SMS","READ_SMS","RECEIVE_SMS","READ_CONTACTS","WRITE_CONTACTS","RECORD_AUDIO","READ_CALL_LOG","CALL_PHONE","ACCESS_FINE_LOCATION","READ_EXTERNAL_STORAGE","MANAGE_EXTERNAL_STORAGE","REQUEST_INSTALL_PACKAGES","SYSTEM_ALERT_WINDOW","BIND_ACCESSIBILITY_SERVICE","READ_PHONE_STATE","CAMERA"];
  info.dangerous=info.permissions.filter(function(x){return DANGER.indexOf(x)>-1;});
  info.name=(info.label&&info.label.length>1&&info.label.indexOf("@")!==0)?info.label:prettyName(info.package,file.name);
  info.category=guessCategory(info.name,info.package);
  return info;
}
if(typeof module!=="undefined"&&module.exports){
  module.exports={parseArsc:parseArsc,parseAxml:parseAxml,parseManifest:parseManifest,
    resolveResAll:resolveResAll,resolveRes:resolveRes,iconCandidates:iconCandidates,
    densityScore:densityScore,extractApkIcon:extractApkIcon,readApkInfo:readApkInfo};
}
