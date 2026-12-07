from PIL import Image,ImageDraw,ImageFont
import os
D=r'本机路径/ai\VideoCut\workspace\projects\project_837ac814d8026b3c6a8e1f2debef98a2\reports\unit-drafts\production_run_0840dfe5cdbca0dffffaac81f75d6bcb\material-trials'
f=ImageFont.truetype(r'本机路径/Windows\Fonts\msyh.ttc',20)
for i,name in enumerate(['商业会议','开发场景','共同观察','人物观察'],1):
 a=Image.new('RGBA',(1280,720),(0,0,0,0));d=ImageDraw.Draw(a);d.rounded_rectangle((525,590,755,630),radius=20,fill=(244,248,248,235));d.rounded_rectangle((699,594,751,626),radius=16,fill=(55,103,231,255));d.text((540,596),name,font=f,fill=(20,31,35,255));d.text((715,596),str(i),font=f,fill='white');a.save(os.path.join(D,'s05-status-%d.png'%i))
