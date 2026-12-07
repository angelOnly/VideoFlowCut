import os, cv2, numpy as np, subprocess
from PIL import Image, ImageDraw, ImageFont, ImageEnhance
D=r'本机路径/ai\VideoCut\workspace\projects\project_837ac814d8026b3c6a8e1f2debef98a2\reports\unit-drafts\production_run_0840dfe5cdbca0dffffaac81f75d6bcb\material-trials'
ff=r'本机路径/Users\13222\anaconda3\envs\comfy_5090_313\Lib\site-packages\imageio_ffmpeg\binaries\ffmpeg-win-x86_64-v7.1.exe'
out=os.path.join(D,'s03-grid-study-v3.mp4')
W,H,FPS=960,540,24
sources=[(0,0),(1,0),(2,0),(0,2),(1,3),(2,2),(1,6),(2,5)]
caps=[]
for idx,offset in sources:
 c=cv2.VideoCapture(os.path.join(D,'s03-source-%d.mp4'%idx)); c.set(cv2.CAP_PROP_POS_MSEC,offset*1000);caps.append(c)
last=[None]*8
focus=cv2.VideoCapture(os.path.join(D,'s03-source-2.mp4'));face=None
font=ImageFont.truetype(r'本机路径/Windows\Fonts\msyhbd.ttc',170)
small=ImageFont.truetype(r'本机路径/Windows\Fonts\msyh.ttc',13)
label=ImageFont.truetype(r'本机路径/Windows\Fonts\msyh.ttc',16)
title=ImageFont.truetype(r'本机路径/Windows\Fonts\msyhbd.ttc',48)
chars='任务能力授权边界'; xs=[60,273,486,699]; ys=[63,277]
tilemask=Image.new('L',(200,200));ImageDraw.Draw(tilemask).rounded_rectangle((0,0,199,199),radius=10,fill=255)
letters=[]
for ch in chars:
 m=Image.new('L',(200,200));d=ImageDraw.Draw(m);bb=d.textbbox((0,0),ch,font=font);d.text(((200-(bb[2]-bb[0]))/2-bb[0],(200-(bb[3]-bb[1]))/2-bb[1]),ch,font=font,fill=255);letters.append(m)
flags=getattr(subprocess,'CREATE_NO_WINDOW',0)
proc=subprocess.Popen([ff,'-hide_banner','-loglevel','error','-y','-f','rawvideo','-pix_fmt','rgb24','-s','960x540','-r','24','-i','-','-an','-c:v','libx264','-preset','veryfast','-crf','21','-pix_fmt','yuv420p',out],stdin=subprocess.PIPE,creationflags=flags)
def clamp(v): return min(1,max(0,v))
for n in range(452):
 t=n/FPS
 if n%3!=2 or n==0:
  for i,c in enumerate(caps):
   ok,f=c.read()
   if ok: last[i]=f
 canvas=Image.new('RGB',(W,H),(4,14,13))
 for i in range(8):
  f=last[i]
  if f is None: continue
  img=Image.fromarray(cv2.cvtColor(f,cv2.COLOR_BGR2RGB)); w,h=img.size; x=(w-h)//2; img=img.crop((x,0,x+h,h)).resize((200,200),Image.Resampling.BILINEAR)
  
  if i in (0,3): img=ImageEnhance.Brightness(img).enhance(2.2)
  appear=max(1 if i in (1,2,5) else 0,clamp((t-i*0.12)/1.0))
  morph=clamp((t-3.55-i*0.11)/1.15)
  mask=Image.blend(tilemask,letters[i],morph).point(lambda a:int(a*appear))
  pos=(xs[i%4],ys[i//4]);canvas.paste(img,pos,mask)
  if t<4.1 and appear>0.7:
   d=ImageDraw.Draw(canvas);d.rounded_rectangle((pos[0]+8,pos[1]+8,pos[0]+37,pos[1]+25),radius=8,fill=(35,88,119));d.text((pos[0]+12,pos[1]+7),f'{i+1:02}',font=small,fill='white')
 if t>=8.2:
  if n%4==0 or face is None:
   ok,fface=focus.read()
   if ok: face=fface
  if t>=14.1: canvas=Image.blend(canvas,Image.new('RGB',(W,H),(4,14,13)),clamp((t-14.1)/1.2))
  d=ImageDraw.Draw(canvas);x,y=xs[1],ys[1]
  if t<10.7:d.rectangle((x-4,y-4,x+204,y+204),outline=(128,182,238),width=3)
  p=clamp((t-9.0)/1.7)
  if t<14.1:
   bx=int(x*(1-p));by=int(y*(1-p));bw=int(200+(W-200)*p);bh=int(200+(H-200)*p)
  else:
   p2=clamp((t-14.1)/1.2);bx=int(170*p2);by=int(75*p2);bw=int(W-(W-620)*p2);bh=int(H-(H-350)*p2)
  f=face
  if f is not None:
   img=Image.fromarray(cv2.cvtColor(f,cv2.COLOR_BGR2RGB));iw,ih=img.size;ratio=bw/bh;cropw=min(iw,int(ih*ratio));croph=min(ih,int(iw/ratio));img=img.crop(((iw-cropw)//2,(ih-croph)//2,(iw+cropw)//2,(ih+croph)//2)).resize((bw,bh),Image.Resampling.BILINEAR);canvas.paste(img,(bx,by))
  if t>=11.2:
   d=ImageDraw.Draw(canvas)
   if t<14.1:d.text((55,H//2-30),'边界',font=title,fill='white',stroke_width=2,stroke_fill=(0,0,0))
   else:d.text((bx+25,by+bh-75),'边界',font=title,fill='white',stroke_width=2,stroke_fill=(0,0,0))
 d=ImageDraw.Draw(canvas)
 if t>=15.3:d.text((355,439),'工作场景 · 授权边界',font=label,fill=(180,192,199))
 d.text((735,20),'工作场景示意',font=label,fill='white',stroke_width=2,stroke_fill=(0,0,0))
 proc.stdin.write(canvas.tobytes())
proc.stdin.close();ret=proc.wait()
for c in caps:c.release()
focus.release()
print('exit',ret,'path',out,flush=True)
