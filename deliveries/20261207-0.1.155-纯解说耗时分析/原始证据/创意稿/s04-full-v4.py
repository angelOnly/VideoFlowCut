import cv2,os,subprocess
from PIL import Image,ImageDraw,ImageFont
D=r'本机路径/ai\VideoCut\workspace\projects\project_837ac814d8026b3c6a8e1f2debef98a2\reports\unit-drafts\production_run_0840dfe5cdbca0dffffaac81f75d6bcb\material-trials';P=r'本机路径/ai\VideoCut\workspace\projects\project_837ac814d8026b3c6a8e1f2debef98a2';ff=r'本机路径/Users\13222\anaconda3\envs\comfy_5090_313\Lib\site-packages\imageio_ffmpeg\binaries\ffmpeg-win-x86_64-v7.1.exe'
W,H=960,540;flags=getattr(subprocess,'CREATE_NO_WINDOW',0)
font=ImageFont.truetype(r'本机路径/Windows\Fonts\msyhbd.ttc',16);small=ImageFont.truetype(r'本机路径/Windows\Fonts\msyh.ttc',13);tiny=ImageFont.truetype(r'本机路径/Windows\Fonts\msyh.ttc',12);big=ImageFont.truetype(r'本机路径/Windows\Fonts\msyhbd.ttc',30);namefont=ImageFont.truetype(r'本机路径/Windows\Fonts\msyhbd.ttc',20)
page=Image.open(os.path.join(P,'assets/derived/source-material/job_ff619cf7-14e8-4541-9611-1b7ae25e0678/page-5.png')).convert('RGB'); photo=Image.open(os.path.join(P,'assets/source/e94d504493b5c913c9d1.jpg')).convert('RGB');photo=photo.crop((1300,540,2450,2070)).resize((108,145),Image.Resampling.LANCZOS)
cap=cv2.VideoCapture(os.path.join(P,'assets/source/f697ac6947943ba709bb.mp4')); prev=cv2.VideoCapture(os.path.join(D,'s03-full-v9.mp4'));prev.set(cv2.CAP_PROP_POS_FRAMES,451);ok,f=prev.read();previous=Image.fromarray(cv2.cvtColor(f,cv2.COLOR_BGR2RGB)) if ok else Image.new('RGB',(W,H),(237,232,218));prev.release()
# 真正证词第 5 页保持英文原文，半透明标记不重绘原句。
def marked(second):
 a=page.convert('RGBA');h=Image.new('RGBA',a.size);d=ImageDraw.Draw(h)
 d.rectangle((572,565,1295,593),fill=(244,78,78,105))
 if second:
  d.rectangle((955,1265,1238,1295),fill=(244,78,78,105));d.rectangle((348,1304,943,1335),fill=(244,78,78,105))
 a=Image.alpha_composite(a,h).convert('RGB');return a.crop((200,535,1338,1360)).resize((430,312),Image.Resampling.LANCZOS)
pages=[marked(False),marked(True)]
subs=[(1088,1125,'如果一家企业放慢脚步'),(1126,1169,'竞争对手仍可能继续向前'),(1175,1196,'面对这样的压力'),(1196,1284,'阿莫代伊主张对一定规模的前沿模型强制进行第三方测试'),(1287,1338,'并让政府有权叫停不可接受的部署')]
def cl(x):return min(1,max(0,x))
def png_to(frame,canvas,x,y,alpha):
 if alpha<=0:return
 mask=Image.new('L',frame.size,int(255*alpha));canvas.paste(frame,(int(x),int(y)),mask)
def openpipe(path):return subprocess.Popen([ff,'-hide_banner','-loglevel','error','-y','-f','rawvideo','-pix_fmt','rgb24','-s','960x540','-r','24','-i','-','-an','-c:v','libx264','-preset','veryfast','-crf','19','-pix_fmt','yuv420p',path],stdin=subprocess.PIPE,creationflags=flags)
clean=openpipe(os.path.join(D,'s04-full-v4-clean.mp4'));withsub=openpipe(os.path.join(D,'s04-full-v4-silent.mp4'));last=None
for n in range(258):
 t=n/24;ok,f=cap.read()
 if ok:last=f
 canvas=Image.new('RGB',(W,H),(238,232,218))
 # 页面和原话相邻上下文留在同一裁幅，第二处标记从 6.25s 建立。
 panel=pages[1 if n>=150 else 0];a=cl((t-.15)/.65);png_to(panel,canvas,18-50*(1-a),70,a)
 d=ImageDraw.Draw(canvas)
 if t>=.5:
  d.text((20,392),'Dario Amodei · 2023 书面证词第 5 页',font=small,fill=(30,30,30));d.text((20,412),'美国参议院司法委员会 · 原文节选',font=small,fill=(30,30,30))
 if t>=.8:
  a=cl((t-.8)/.55);x=int(505+80*(1-a));d.rectangle((x,60,x+300,420),fill=(196,34,32));canvas.paste(photo,(x+15,80));d=ImageDraw.Draw(canvas);d.text((x+135,92),'阿莫代伊',font=namefont,fill='white');d.text((x+135,126),'Anthropic CEO',font=small,fill='white');d.text((x+15,230),'照片：TechCrunch 活动',font=tiny,fill='white')
  if n<150:
   d.text((x+15,273),'测试与审计',font=big,fill='white');d.text((x+15,330),'针对更强的新模型',font=small,fill='white')
  else:
   d.text((x+15,267),'部署前',font=big,fill='white');d.text((x+15,313),'按标准通过测试',font=ImageFont.truetype(r'本机路径/Windows\Fonts\msyhbd.ttc',23),fill='white');d.text((x+15,371),'对应左侧证词摘句',font=small,fill='white')
 if t>=.5 and last is not None:
  a=cl((t-.5)/.7);f2=Image.fromarray(cv2.cvtColor(last,cv2.COLOR_BGR2RGB));iw,ih=f2.size;cw=int(ih*120/518);f2=f2.crop(((iw-cw)//2,0,(iw+cw)//2,ih)).resize((120,518),Image.Resampling.BILINEAR);png_to(f2,canvas,825+100*(1-a),8,a);d=ImageDraw.Draw(canvas);d.text((828,494),'商业会议示意',font=tiny,fill='white',stroke_width=2,stroke_fill='black')
 if t<.8:canvas=Image.blend(previous,canvas,cl(t/.8))
 clean.stdin.write(canvas.tobytes());d=ImageDraw.Draw(canvas)
 for start,end,s in subs:
  if start<=1086+n<end:
   bb=d.textbbox((0,0),s,font=font,stroke_width=1);sw=bb[2]-bb[0];d.rounded_rectangle(((W-sw)//2-10,476,(W+sw)//2+10,506),radius=3,fill='black');d.text(((W-sw)//2,480),s,font=font,fill='white',stroke_width=1,stroke_fill='black');break
 withsub.stdin.write(canvas.tobytes())
for pr in (clean,withsub):pr.stdin.close()
for pr in (clean,withsub):
 if pr.wait():raise RuntimeError('视频编码失败')
cap.release()
audio=os.path.join(P,'assets/speech/speech-job_68d8765f-3276-4b16-aee3-a0e3e50d2113.wav')
r=subprocess.run([ff,'-hide_banner','-loglevel','error','-y','-i',os.path.join(D,'s04-full-v4-silent.mp4'),'-ss','45.25','-i',audio,'-t',str(258/24),'-map','0:v','-map','1:a','-c:v','copy','-c:a','aac','-b:a','192k',os.path.join(D,'s04-full-v4.mp4')],creationflags=flags)
if r.returncode:raise RuntimeError('音频拼接失败')
# 同版最后 48 帧；重新编码只影响压缩，不另行创作画面。
for name in ('s04-full-v4.mp4','s04-full-v4-clean.mp4'):
 out='s04-tail-v4.mp4' if name=='s04-full-v4.mp4' else 's04-tail-v4-clean.mp4'
 r=subprocess.run([ff,'-hide_banner','-loglevel','error','-y','-ss','8.75','-i',os.path.join(D,name),'-frames:v','48','-c:v','libx264','-preset','veryfast','-crf','19','-c:a','aac',os.path.join(D,out)],creationflags=flags)
 if r.returncode:raise RuntimeError('尾段导出失败')
print('完成',flush=True)
