import cv2,os,subprocess
from PIL import Image,ImageDraw,ImageFont
D=r'本机路径/ai\VideoCut\workspace\projects\project_837ac814d8026b3c6a8e1f2debef98a2\reports\unit-drafts\production_run_0840dfe5cdbca0dffffaac81f75d6bcb\material-trials';P=r'本机路径/ai\VideoCut\workspace\projects\project_837ac814d8026b3c6a8e1f2debef98a2';ff=r'本机路径/Users\13222\anaconda3\envs\comfy_5090_313\Lib\site-packages\imageio_ffmpeg\binaries\ffmpeg-win-x86_64-v7.1.exe'
W,H=960,540;flags=getattr(subprocess,'CREATE_NO_WINDOW',0)
font=ImageFont.truetype(r'本机路径/Windows\Fonts\msyhbd.ttc',16);small=ImageFont.truetype(r'本机路径/Windows\Fonts\msyh.ttc',13);tiny=ImageFont.truetype(r'本机路径/Windows\Fonts\msyh.ttc',12);big=ImageFont.truetype(r'本机路径/Windows\Fonts\msyhbd.ttc',30);namefont=ImageFont.truetype(r'本机路径/Windows\Fonts\msyhbd.ttc',20)
page=Image.open(os.path.join(P,'assets/derived/source-material/job_ff619cf7-14e8-4541-9611-1b7ae25e0678/page-5.png')).convert('RGB'); photo=Image.open(os.path.join(P,'assets/source/e94d504493b5c913c9d1.jpg')).convert('RGB');photo=photo.crop((1300,540,2450,2070)).resize((108,145),Image.Resampling.LANCZOS)
cap=cv2.VideoCapture(os.path.join(P,'assets/source/f697ac6947943ba709bb.mp4')); prev=cv2.VideoCapture(os.path.join(D,'s03-full-v11-clean.mp4'));prev.set(cv2.CAP_PROP_POS_FRAMES,451);ok,f=prev.read();previous=Image.fromarray(cv2.cvtColor(f,cv2.COLOR_BGR2RGB)) if ok else Image.new('RGB',(W,H),(237,232,218));prev.release()
# 真正证词第 5 页保持英文原文，半透明标记不重绘原句。
def marked(second):
 a=page.convert('RGBA');h=Image.new('RGBA',a.size);d=ImageDraw.Draw(h)
 d.rectangle((572,565,1295,593),fill=(244,78,78,105))
 if second:
  d.rectangle((955,1265,1238,1295),fill=(244,78,78,105));d.rectangle((348,1304,943,1335),fill=(244,78,78,105))
 a=Image.alpha_composite(a,h).convert('RGB');return a.crop((200,535,1338,1360))
pages=[marked(False),marked(True)]
subs=[(1088,1125,'如果一家企业放慢脚步'),(1126,1169,'竞争对手仍可能继续向前'),(1175,1196,'面对这样的压力'),(1196,1284,'阿莫代伊主张对一定规模的前沿模型强制进行第三方测试'),(1287,1338,'并让政府有权叫停不可接受的部署')]
def cl(x):return min(1,max(0,x))
def png_to(frame,canvas,x,y,alpha):
 if alpha<=0:return
 mask=frame.getchannel('A').point(lambda v:int(v*alpha)) if frame.mode=='RGBA' else Image.new('L',frame.size,int(255*alpha));canvas.paste(frame,(int(x),int(y)),mask)
def openpipe(path):return subprocess.Popen([ff,'-hide_banner','-loglevel','error','-y','-f','rawvideo','-pix_fmt','rgb24','-s','960x540','-r','24','-i','-','-an','-c:v','libx264','-preset','veryfast','-crf','19','-pix_fmt','yuv420p',path],stdin=subprocess.PIPE,creationflags=flags)
clean=openpipe(os.path.join(D,'s04-full-v6-clean.mp4'));last=None
for n in range(258):
 t=n/24;ok,f=cap.read()
 if ok:last=f
 canvas=Image.new('RGB',(W,H),(238,232,218))
 # 页面和原话相邻上下文留在同一裁幅，第二处标记从 6.25s 建立。
 # 第一处红标建立后推进，到达最大后复位，保护已交第五场的最后 48 帧。
 q=cl((n-48)/96)*(1-cl((n-144)/66));zoom=1+.10*q;pw=round(430*zoom);ph=round(312*zoom);panel=pages[1 if n>=150 else 0].resize((pw,ph),Image.Resampling.LANCZOS).convert('RGBA')
 if q>0:panel=panel.rotate(1.2*q,resample=Image.Resampling.BICUBIC,expand=True)
 a=cl((t-.15)/.65);png_to(panel,canvas,18-50*(1-a),382-panel.height,a)
 d=ImageDraw.Draw(canvas)
 if t>=.5:
  d.text((20,392),'Dario Amodei · 2023 书面证词第 5 页',font=small,fill=(30,30,30));d.text((20,412),'美国参议院司法委员会 · 原文节选',font=small,fill=(30,30,30))
 if t>=.8:
  a=cl((t-.8)/.55);x=int(505+80*(1-a));d.rectangle((x,60,x+300,420),fill=(196,34,32));d=ImageDraw.Draw(canvas)
  large=ImageFont.truetype(r'本机路径/Windows\Fonts\msyhbd.ttc',94);top=ImageFont.truetype(r'本机路径/Windows\Fonts\msyhbd.ttc',39);mid=ImageFont.truetype(r'本机路径/Windows\Fonts\msyhbd.ttc',25)
  if n<150:
   d.text((x+16,74),'测试与',font=top,fill='white');d.text((x+16,128),'审计',font=large,fill=(12,12,12));d.text((x+18,255),'针对更强的新模型',font=mid,fill='white')
  else:
   d.text((x+16,74),'部署前',font=top,fill='white');d.text((x+16,128),'通过',font=large,fill=(12,12,12));d.text((x+18,255),'标准测试',font=mid,fill='white');d.text((x+18,294),'对应左侧证词摘句',font=small,fill='white')
  portrait=photo.resize((48,64),Image.Resampling.LANCZOS);canvas.paste(portrait,(x+16,340));d=ImageDraw.Draw(canvas);d.text((x+75,340),'阿莫代伊 · Anthropic CEO',font=small,fill='white');d.text((x+75,364),'照片：TechCrunch 活动',font=tiny,fill='white')
 if t>=.5 and last is not None:
  a=cl((t-.5)/.7);f2=Image.fromarray(cv2.cvtColor(last,cv2.COLOR_BGR2RGB));iw,ih=f2.size;cw=int(ih*120/518);f2=f2.crop(((iw-cw)//2,0,(iw+cw)//2,ih)).resize((120,518),Image.Resampling.BILINEAR);png_to(f2,canvas,825+100*(1-a),8,a);d=ImageDraw.Draw(canvas);d.text((828,494),'商业会议示意',font=tiny,fill='white',stroke_width=2,stroke_fill='black')
 if t<.8:canvas=Image.blend(previous,canvas,cl(t/.8))
 clean.stdin.write(canvas.tobytes())
clean.stdin.close()
if clean.wait():raise RuntimeError('视频编码失败')
cap.release()
print('完成',flush=True)
