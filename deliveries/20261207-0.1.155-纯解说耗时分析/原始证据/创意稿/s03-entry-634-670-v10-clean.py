import os,cv2,subprocess
from PIL import Image,ImageDraw,ImageFont,ImageFilter
D=r'本机路径/ai\VideoCut\workspace\projects\project_837ac814d8026b3c6a8e1f2debef98a2\reports\unit-drafts\production_run_0840dfe5cdbca0dffffaac81f75d6bcb\material-trials'; W,H=960,540
ff=r'本机路径/Users\13222\anaconda3\envs\comfy_5090_313\Lib\site-packages\imageio_ffmpeg\binaries\ffmpeg-win-x86_64-v7.1.exe'
s02=cv2.VideoCapture(os.path.join(D,'s02-134-v9.mp4'));s02.set(cv2.CAP_PROP_POS_FRAMES,315);ok,frame=s02.read();assert ok,'第二场末帧读取失败';back=Image.fromarray(cv2.cvtColor(frame,cv2.COLOR_BGR2RGB));s02.release();old=back.crop((645,110,925,300));clean=back.copy();ImageDraw.Draw(clean).rectangle((641,106,930,350),fill=(238,233,218));dark=Image.new('RGB',(W,H),(4,14,13));cap=cv2.VideoCapture(os.path.join(D,'s03-source-2.mp4'));cap.set(cv2.CAP_PROP_POS_MSEC,7583)
files=[5,6,2,3,7,1,4,0];caps=[]
for i in files:
 c=cv2.VideoCapture(os.path.join(D,'s03-source-%d.mp4'%i));caps.append(c)
last=[None]*8;xs=[60,273,486,699];ys=[63,277];font=ImageFont.truetype(r'本机路径/Windows\Fonts\msyhbd.ttc',16)
proc=subprocess.Popen([ff,'-hide_banner','-loglevel','error','-y','-f','rawvideo','-pix_fmt','rgb24','-s','960x540','-r','24','-i','-','-an','-c:v','libx264','-preset','veryfast','-crf','19','-pix_fmt','yuv420p',os.path.join(D,'s03-entry-634-670-v10-clean.mp4')],stdin=subprocess.PIPE,creationflags=getattr(subprocess,'CREATE_NO_WINDOW',0))
def cl(v):return max(0,min(1,v))
def fit(im,w,h):
 iw,ih=im.size;r=w/h
 if iw/ih>r: nw=int(ih*r);im=im.crop(((iw-nw)//2,0,(iw+nw)//2,ih))
 else: nh=int(iw/r);im=im.crop((0,(ih-nh)//2,iw,(ih+nh)//2))
 return im.resize((w,h),Image.Resampling.LANCZOS)
for n in range(36):
 t=n/24;p=cl(t/1.15);cleared=Image.blend(back,clean,cl(t/0.15));can=Image.blend(cleared,dark,p)
 for i,c in enumerate(caps):
  ok,f=c.read()
  if ok:last[i]=f
  if i==2 or last[i] is None:continue
  alpha=cl((t-0.55-i*0.045)/0.55)
  if alpha<=0:continue
  im=fit(Image.fromarray(cv2.cvtColor(last[i],cv2.COLOR_BGR2RGB)),200,200);mask=Image.new('L',(200,200));ImageDraw.Draw(mask).rounded_rectangle((0,0,199,199),radius=10,fill=int(255*alpha));can.paste(im,(xs[i%4],ys[i//4]),mask)
 ok,f=cap.read()
 if ok:
  live=Image.fromarray(cv2.cvtColor(f,cv2.COLOR_BGR2RGB))
 else:live=old
 x=int(645-159*p);y=int(110-47*p);w=int(280-80*p);h=int(190+10*p)
 old2=old.resize((w,h),Image.Resampling.LANCZOS)
 iw,ih=live.size;ratio=w/h;cropw=min(iw,int(ih*ratio));live2=live.crop((0,0,cropw,ih)).resize((w,h),Image.Resampling.LANCZOS)
 a=int(w*0.45);part=live2.crop((a,0,w,h)).filter(ImageFilter.GaussianBlur(3));part=Image.blend(part,Image.new('RGB',part.size,(0,0,0)),0.08);live2.paste(part,(a,0))
 picture=Image.blend(old2,live2,cl(t/0.12));can.paste(picture,(x,y))
 if t<0.7:
  overlay=Image.new('RGBA',(W,H));q=ImageDraw.Draw(overlay);alpha=int(255*(1-cl(t/.7)));q.rectangle((x-3,y-3,x+w+3,y+h+3),outline=(182,146,75,alpha),width=3);q.rectangle((x+5,y+h+4,x+90,y+h+23),fill=(23,23,23,alpha));q.text((x+9,y+h+5),'工作情境示意',font=ImageFont.truetype(r'本机路径/Windows\Fonts\msyh.ttc',12),fill=(255,255,255,alpha));q.text((x+5,y+h+28),'人设定 · 人验证',font=font,fill=(25,25,25,alpha));can=Image.alpha_composite(can.convert('RGBA'),overlay).convert('RGB')
 if n==0:can=back.copy()
 if t>=0.6:
  d=ImageDraw.Draw(can);d.text((735,20),'工作场景示意',font=font,fill='white',stroke_width=2,stroke_fill='black')
 if False:
  d=ImageDraw.Draw(can);s='当AI能接手更多任务';bb=d.textbbox((0,0),s,font=font,stroke_width=1);sw=bb[2]-bb[0];d.rounded_rectangle(((W-sw)//2-10,476,(W+sw)//2+10,506),radius=3,fill=(0,0,0));d.text(((W-sw)//2,480),s,font=font,fill='white',stroke_width=1,stroke_fill='black')
 proc.stdin.write(can.tobytes())
proc.stdin.close();rc=proc.wait();cap.release()
for c in caps:c.release()
print('exit',rc,flush=True)
