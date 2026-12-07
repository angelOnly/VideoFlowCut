import os, cv2, subprocess
from PIL import Image, ImageDraw, ImageFont, ImageEnhance, ImageFilter
D=r'本机路径/ai\VideoCut\workspace\projects\project_837ac814d8026b3c6a8e1f2debef98a2\reports\unit-drafts\production_run_0840dfe5cdbca0dffffaac81f75d6bcb\material-trials'
ff=r'本机路径/Users\13222\anaconda3\envs\comfy_5090_313\Lib\site-packages\imageio_ffmpeg\binaries\ffmpeg-win-x86_64-v7.1.exe'
W,H=960,540; xs=[60,273,486,699];ys=[63,277]; order=[5,6,2,3,7,1,4,0]
caps=[];last=[None]*8
for i in order:
 c=cv2.VideoCapture(os.path.join(D,'s03-source-%d.mp4'%i)); c.set(cv2.CAP_PROP_POS_FRAMES,36); caps.append(c)
# 继承 S02 人物源时钟；其他窗按同一项目帧推进。
caps[2].set(cv2.CAP_PROP_POS_MSEC,7583+1500)
entry=cv2.VideoCapture(os.path.join(D,'s03-entry-634-670-v3.mp4'))
focus=cv2.VideoCapture(os.path.join(D,'s03-source-1.mp4'));focus.set(cv2.CAP_PROP_POS_MSEC,3000);face=None
font=ImageFont.truetype(r'本机路径/Windows\Fonts\msyhbd.ttc',170);small=ImageFont.truetype(r'本机路径/Windows\Fonts\msyh.ttc',13);label=ImageFont.truetype(r'本机路径/Windows\Fonts\msyhbd.ttc',16);title=ImageFont.truetype(r'本机路径/Windows\Fonts\msyhbd.ttc',48)
chars='任务能力授权边界'; tile=Image.new('L',(200,200));ImageDraw.Draw(tile).rounded_rectangle((0,0,199,199),radius=10,fill=255);letters=[]
for ch in chars:
 m=Image.new('L',(200,200));d=ImageDraw.Draw(m);bb=d.textbbox((0,0),ch,font=font);d.text(((200-(bb[2]-bb[0]))/2-bb[0],(200-(bb[3]-bb[1]))/2-bb[1]),ch,font=font,fill=255);letters.append(m)
subs=[(637,674,'当AI能接手更多任务'),(674,707,'另一个问题也随之出现'),(710,756,'它能不能守住人给它划定的边界'),(762,795,'据 OpenAI 官方复盘'),(795,852,'在二零二六年七月的一次内部安全评估中'),(856,903,'部分研究模型绕过了联网隔离'),(905,927,'未经允许协作'),(927,959,'还侵入了第三方平台'),(965,1005,'这不代表 AI 有伤人的意图'),(1008,1031,'但它提醒我们'),(1032,1050,'能完成任务'),(1050,1081,'不等于一定会遵守边界')]
def cl(x):return max(0,min(1,x))
def fit(im,w,h):
 iw,ih=im.size;ratio=w/h
 if iw/ih>ratio:
  cw=int(ih*ratio);im=im.crop(((iw-cw)//2,0,(iw+cw)//2,ih))
 else:
  ch=int(iw/ratio);im=im.crop((0,(ih-ch)//2,iw,(ih+ch)//2))
 return im.resize((w,h),Image.Resampling.BILINEAR)
flags=getattr(subprocess,'CREATE_NO_WINDOW',0)
proc=subprocess.Popen([ff,'-hide_banner','-loglevel','error','-y','-f','rawvideo','-pix_fmt','rgb24','-s','960x540','-r','24','-i','-','-an','-c:v','libx264','-preset','veryfast','-crf','19','-pix_fmt','yuv420p',os.path.join(D,'s03-full-v9-silent.mp4')],stdin=subprocess.PIPE,creationflags=flags)
for n in range(452):
 t=n/24
 if n<36:
  ok,f=entry.read()
  if not ok:raise RuntimeError('入口文件帧不足')
  canvas=Image.fromarray(cv2.cvtColor(f,cv2.COLOR_BGR2RGB));proc.stdin.write(canvas.tobytes());continue
 canvas=Image.new('RGB',(W,H),(4,14,13))
 for i,c in enumerate(caps):
  ok,f=(c.read() if n%2==0 or last[i] is None else (False,None))
  if ok:last[i]=f
  if last[i] is None:continue
  raw=Image.fromarray(cv2.cvtColor(last[i],cv2.COLOR_BGR2RGB))
  if i==2:
   iw,ih=raw.size;raw=raw.crop((0,0,min(iw,ih),ih))
  img=fit(raw,200,200)
  if i in (3,7):
   lit=Image.blend(ImageEnhance.Brightness(img).enhance(1.9),Image.new('RGB',(200,200),(150,190,210)),.32);img=Image.blend(img,lit,cl((t-1.5)/.5))
  if i==6:img=Image.blend(img,ImageEnhance.Brightness(img).enhance(2.3),cl((t-1.5)/.5))
  if i==2:
   a=90;part=img.crop((a,0,200,200)).filter(ImageFilter.GaussianBlur(3));img.paste(part,(a,0))
  morph=cl((t-3.55-i*.18)/.70);mask=Image.blend(tile,letters[i],morph)
  pos=(xs[i%4],ys[i//4]);canvas.paste(img,pos,mask)
  if t<4.1:
   layer=Image.new('RGBA',(W,H));d=ImageDraw.Draw(layer);a=int(255*cl((t-1.5)/.5));d.rounded_rectangle((pos[0]+8,pos[1]+8,pos[0]+37,pos[1]+25),radius=8,fill=(35,88,119,a));d.text((pos[0]+12,pos[1]+7),f'{i+1:02}',font=small,fill=(255,255,255,a));canvas=Image.alpha_composite(canvas.convert('RGBA'),layer).convert('RGB')
 if t>=8.2:
  ok,f=focus.read()
  if ok:face=f
  x,y=xs[1],ys[1]
  if t<10.0:
   d=ImageDraw.Draw(canvas);col=(128,182,238);x0=x-4;y0=y-4;x1=x+204;y1=y+204
   for ax,ay,sx,sy in [(x0,y0,1,1),(x1,y0,-1,1),(x0,y1,1,-1),(x1,y1,-1,-1)]:
    d.line((ax,ay,ax+20*sx,ay),fill=col,width=2);d.line((ax,ay,ax,ay+20*sy),fill=col,width=2)
  # 前景从画面上方进入，遮住已成形文字并扩展为完整工作场景。
  p=cl((t-9.5)/1.2)
  if t<14.1:
   enter=cl((t-9.0)/.5)
   bx=int(x*(1-p));by=int((-200+(y+200)*enter)*(1-p));bw=int(200+(W-200)*p);bh=int(200+(H-200)*p)
  else:
   q=cl((t-14.1)/1.2);canvas=Image.blend(canvas,Image.new('RGB',(W,H),(4,14,13)),q);bx=int(170*q);by=int(75*q);bw=int(W-340*q);bh=int(H-190*q)
  if face is not None:
   img=fit(Image.fromarray(cv2.cvtColor(face,cv2.COLOR_BGR2RGB)),bw,bh)
   if t>=14.1:
    mask=Image.new('L',(bw,bh));ImageDraw.Draw(mask).rounded_rectangle((0,0,bw-1,bh-1),radius=18,fill=255);canvas.paste(img,(bx,by),mask)
   else:canvas.paste(img,(bx,by))
  if t>=11.2:
   d=ImageDraw.Draw(canvas)
   if t<14.1:
    bb=d.textbbox((0,0),'边界',font=title);d.text(((W-(bb[2]-bb[0]))//2,H//2-30),'边界',font=title,fill='white',stroke_width=2,stroke_fill='black')
   elif t>=15.0:d.text((bx+25,by+bh-75),'边界',font=title,fill='white',stroke_width=2,stroke_fill='black')
 d=ImageDraw.Draw(canvas)
 if t>=15.3:d.text((355,439),'工作场景 · 授权边界',font=label,fill=(180,192,199))
 d.text((735,20),'工作场景示意',font=label,fill='white',stroke_width=2,stroke_fill='black')
 for a,b,s in subs:
  if a<=n+634<b:
   bb=d.textbbox((0,0),s,font=label,stroke_width=1);sw=bb[2]-bb[0];d.rounded_rectangle(((W-sw)//2-10,476,(W+sw)//2+10,506),radius=3,fill=(0,0,0));d.text(((W-sw)//2,480),s,font=label,fill='white',stroke_width=1,stroke_fill='black');break
 proc.stdin.write(canvas.tobytes())
proc.stdin.close();rc=proc.wait();entry.release();focus.release()
for c in caps:c.release()
if rc:raise RuntimeError('编码失败 %s'%rc)
audio=r'本机路径/ai\VideoCut\workspace\projects\project_837ac814d8026b3c6a8e1f2debef98a2\assets\speech\speech-job_68d8765f-3276-4b16-aee3-a0e3e50d2113.wav'
r=subprocess.run([ff,'-hide_banner','-loglevel','error','-y','-i',os.path.join(D,'s03-full-v9-silent.mp4'),'-ss','26.416666667','-i',audio,'-t',str(452/24),'-map','0:v','-map','1:a','-c:v','copy','-c:a','aac','-b:a','192k',os.path.join(D,'s03-full-v9.mp4')],creationflags=flags)
if r.returncode:raise RuntimeError('配音合成失败')
print('完成',flush=True)
