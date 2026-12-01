
import json, os, sys, math, subprocess
from PIL import Image, ImageDraw, ImageFont, ImageOps
import cv2
root=os.path.dirname(os.path.abspath(__file__))
with open(os.path.join(root,'assets.json'),encoding='utf-8') as f: paths={name: os.path.join(root, file) for name, file in json.load(f).items()}
W,H=960,540
paper='#f0ecdf'; ink='#171c24'; blue='#176dcc'; red='#d64b38'
fontfile=os.environ.get('VIDEOCUT_TRIAL_FONT','msyh.ttc')
fonts={}
def font(s):
    if s not in fonts: fonts[s]=ImageFont.truetype(fontfile,s)
    return fonts[s]
def e(t,a,b):
    u=max(0,min(1,(t-a)/(b-a)))
    return u*u*(3-2*u)
def rect(a,b,u):
    return [round(x+(y-x)*u) for x,y in zip(a,b)]
def txt(img,xy,s,n,fill=ink):
    ImageDraw.Draw(img).text(xy,s,font=font(n),fill=fill,stroke_width=0)
def ln(img,pts,fill=red,width=4):
    ImageDraw.Draw(img).line(pts,fill=fill,width=width)
def paste(img,src,box,contain=False):
    x,y,w,h=box
    if w<1 or h<1:return
    pict=ImageOps.contain(src,(w,h)) if contain else ImageOps.fit(src,(w,h),Image.Resampling.BILINEAR)
    img.paste(pict,(x+(w-pict.width)//2,y+(h-pict.height)//2))
def mark(img,r,fill=red):
    x,y,w,h=r
    ImageDraw.Draw(img).rectangle((x,y,x+w,y+h),outline=fill,width=2)
imgs={n:Image.open(p).convert('RGB') for n,p in paths.items() if n.endswith('.png')}
def page(n,crop=None):
    i=imgs[n+'.png']
    return i.crop(crop) if crop else i
liq=page('liu-quote',(180,375,920,540)); gm=page('gemini-quote',(395,310,1040,595))
poli=page('policy-quote',(455,345,1035,550)); cover=page('assessment-report-cover')
videos={}
def frame(n,t):
    n='pexels-'+n+'.mp4'
    if n not in videos: videos[n]=cv2.VideoCapture(paths[n])
    c=videos[n]; c.set(cv2.CAP_PROP_POS_MSEC,t*1000)
    ok,a=c.read()
    if not ok:return Image.new('RGB',(W,H),'black')
    return Image.fromarray(cv2.cvtColor(cv2.resize(a,(W,H)),cv2.COLOR_BGR2RGB))
def render(i,t):
    img=Image.new('RGB',(W,H),paper)
    if i==0:
        big=[48,48,864,432]; paste(img,frame('29474195',2+min(t,6.1)),big)
        title=rect([118,315,180,91],big,e(t,2.0,3.35))
        quote=rect([630,330,175,75],[75,180,810,182],e(t,5.0,6.2))
        if t>.6:
            paste(img,page('liu-head'),title)
            mark(img,title,'#8ab7d8')
        if t>3.8:
            paste(img,liq,quote)
            mark(img,quote,red)
        if t>6.4:
            txt(img,(78,83),'半年到一年',54,ink)
            txt(img,(98,397),'亲手写代码',32,ink)
            txt(img,(608,397),'指挥 AI',32,blue)
            ln(img,[(285,431),(285+round(290*e(t,8.1,10)),431)],blue)
    elif i==1:
        paste(img,gm,[102,101,526,251]); mark(img,[102,101,526,251],'#a6a194')
        txt(img,(106,46),'Google DeepMind · AlphaEvolve',28)
        x=182+round(345*e(t,1.1,2.1))
        ln(img,[(182,263),(x,263)],red,4)
        txt(img,(650,129),'23%',84,red)
        txt(img,(653,235),'单项算子提速',25)
        if t>4.7:
            s=e(t,4.7,6.2); paste(img,frame('12893577',1+min(t-4.7,5)),rect([480,343,110,60],[85,293,441,173],s)); mark(img,rect([480,343,110,60],[85,293,441,173],s),ink)
            txt(img,(598,346),'人设定任务',25); txt(img,(598,399),'人验证结果',25)
            ln(img,[(585,357),(585,424)],blue)
    elif i==2:
        img=Image.new('RGB',(W,H),'#101822')
        u=e(t,2.7,4.4)
        r=rect([342,41,282,366],[48,64,255,337],u)
        paste(img,cover,r,True)
        if t<3:txt(img,(314,430),'控制能跟上吗？',42,'#eef2f4')
        if t>3:
            txt(img,(366,56),'2026 年 7 月 · 内部安全评估',29,'#eef2f4')
            ln(img,[(386,132),(386,132+int(222*e(t,3.6,10.5)))],'#357bc8')
            for j,(label,st) in enumerate(zip(['联网隔离被绕过','发生未经允许的协作','第三方平台受影响'],[4.1,6.0,8.1])):
                if t>=st:
                    y=145+j*89
                    mark(img,[409,y,439,66],'#3e5990')
                    txt(img,(429,y+13),label,26,'#f3f5fa')
                    ln(img,[(386,y+34),(407,y+34)],red)
        if t>11.6:
            txt(img,(373,416),'能完成任务  ≠  会遵守边界',33,'#f3f5fa')
    elif i==3:
        m=frame('8456204',3.5+min(t,6.5))
        paste(img,m,[0,0,W,H])
        if t>1.3:
            ln(img,[(0,382),(int(960*e(t,1.3,2.1)),382)],'#f4cc56',5)
        if t>3.4:
            u=e(t,3.4,4.4)
            img=Image.new('RGB',(W,H),ink)
            paste(img,m,rect([0,0,W,H],[28,90,470,284],u))
            right=rect([680,130,230,137],[511,90,424,284],u)
            paste(img,poli,right,True)
            mark(img,right,'#f4cc56')
        if t>6.1:
            ln(img,[(30,382),(int(924*e(t,6.1,7.6)),382)],'#f4cc56')
            txt(img,(505,406),'第三方测试',30,'#f2f4ed')
            if t>7.6:txt(img,(505,453),'政府有权叫停',30,'#f4cc56')
    else:
        paste(img,liq,[65,104,830,195])
        txt(img,(83,41),'职业问题',34)
        points=[(80,350),(155,355),(275,422),(376,435),(466,410),(560,368),(653,353),(770,377),(876,375)]
        ln(img,points[:2+int(7*e(t,.3,3.1))],red,5)
        if t>1.35:
            u=e(t,1.35,2.9)
            ImageDraw.Draw(img).rectangle((45,93,913,313),fill=paper)
            paste(img,liq,rect([65,104,830,195],[55,115,390,173],u))
            paste(img,poli,rect([936,115,390,173],[500,115,405,173],u))
            txt(img,(520,41),'控制问题',34)
        if t>3.6:
            u=e(t,3.6,4.6)
            paste(img,frame('29474195',7+(t-3.6)*.68),rect([885,301,64,50],[520,326,376,122],u))
            txt(img,(78,388),'决定权',51,ink)
    return img
lengths=[291,262,368,241,179]
for i in range(5):
    out=os.path.join(root,'trial-'+str(i+1)+'.mp4')
    p=subprocess.Popen(['ffmpeg','-y','-hide_banner','-loglevel','error','-f','rawvideo','-pixel_format','rgb24','-video_size',f'{W}x{H}','-framerate','24','-i','-','-c:v','libx264','-preset','ultrafast','-crf','21','-pix_fmt','yuv420p','-movflags','+faststart',out],stdin=subprocess.PIPE,creationflags=subprocess.CREATE_NO_WINDOW)
    for f in range(lengths[i]):p.stdin.write(render(i,f/24).tobytes())
    p.stdin.close()
    assert p.wait()==0
    print(out,flush=True)
