from PIL import Image, ImageDraw, ImageFont
import sys, os, subprocess
folder,out=sys.argv[1:]
W,H,FPS=960,540,24
def asset(name, box=None):
    img=Image.open(os.path.join(folder,name+".png")).convert("RGB")
    return img.crop(box) if box else img
liuhead=asset("liu-head",(205,64,1175,781))
liubody=asset("liu-body",(215,287,1150,560))
ohead=asset("openai-head",(16,12,1400,240))
obody=asset("openai-body")
phead=asset("policy-head",(405,30,915,370))
pbody=asset("policy-body",(411,346,1030,702))
font=os.path.join(os.environ["WINDIR"],"Fonts","msyhbd.ttc")
fonts={n:ImageFont.truetype(font,n) for n in [16,19,22,25,28,31,37,46,70]}
paper,ink,muted,accent,white="#eceade","#17362f","#738c7c","#c44d35","#fbf8ec"
def s(t,a,b):
    x=max(0,min(1,(t-a)/(b-a)))
    return x*x*(3-2*x)
def w(img,resized,box):
    x,y,wi,h=map(round,box)
    img.paste(resized.resize((wi,h),Image.Resampling.BICUBIC),(x,y))
def tx(d,pos,label,n=22,color=ink):
    d.text(pos,label,font=fonts[n],fill=color)
def card(d,box,label,color=white,n=25,txt=ink):
    d.rounded_rectangle(box,14,fill=color)
    tx(d,(box[0]+17,box[1]+16),label,n,txt)
def cut01(t,canvas):
    d=ImageDraw.Draw(canvas)
    if t<2.4:
        w(canvas,liuhead,(95-30*s(t,1.0,2.4),85,760,370))
        shift=round(980*(1-s(t,1.1,2.4)))
        card(d,(660+shift,310,880+shift,377),"算子工程师",ink,25,white)
        return
    off=round(665*(1-s(t,2.4,3.1)))
    for xy in [(185,150),(746,150),(185,366),(746,366)]:
        d.line((479+off,257,xy[0]+off,xy[1]),fill=accent,width=3)
    w(canvas,liuhead,(66+off,98,270,148))
    w(canvas,liubody,(647+off,101,250,120))
    card(d,(85+off,345,285+off,405),"亲手写代码")
    card(d,(675+off,345,875+off,405),"指挥 AI")
    card(d,(337+off,205,621+off,304),"刘胜与",ink,46,white)
    q=s(t,4.25,5.4)
    if q:d.arc((321+off,188,641+off,326),-114,-114+355*q,fill=accent,width=8)
    if t>=5.3:
        k=s(t,5.3,8.7)
        d.line((173,436,173+574*k,436),fill=muted,width=3)
        d.ellipse((166+574*k,429,180+574*k,443),fill=accent)
        tx(d,(70,461),"半年至一年 · 当事人预测",25,ink)
    if t>=9:
        q=s(t,9,10.2)
        d.rectangle((651-63*q,335-45*q,907,411+80*q),outline=ink,width=round(2+q*5))
        tx(d,(652,412),"下一步，具体看一项计算",19)
def cut03(t,canvas):
    d=ImageDraw.Draw(canvas)
    q=s(t,0,2.3)
    if t<7.4:
        w(canvas,ohead,(83+31*q,93-35*q,781,142))
        w(canvas,obody,(84+31*q,304-69*q,686+31*q,96+12*q))
        for i,(x,y,x2) in enumerate([(117,273,575),(117,310,825),(117,345,781)]):
            r=s(t,2.8+i*1.02,3.45+i*1.02)
            if r:d.line((x,y,x+(x2-x)*r,y),fill=accent,width=4)
        if t>4.8:card(d,(671,358,898,421),"2026 年 7 月",ink,25,white)
    else:
        k=s(t,7.4,8.05)
        w(canvas,obody,(110,156-11*k,735-88*k,91))
        d.rectangle((110,268,745,430),outline=ink,width=3)
        tx(d,(130,280),"内部评估 · 边界示意",22)
        ox=round(730+88*s(t,8.4,9.5))
        d.line((530,363,ox,363),fill=accent,width=6)
        d.ellipse((ox-11,352,ox+11,374),fill=accent)
        d.line((745,321,745,409),fill=ink,width=4)
        tx(d,(650,399),"边界",22)
        if t>=9.6:tx(d,(477,452),"任务可完成，边界仍要核验",28)
def cut04(t,canvas):
    d=ImageDraw.Draw(canvas)
    if t<2.5:
        for j in range(3):
            y=136+j*67
            d.line((102,y,850,y),fill=muted,width=2)
            p=s(t,0.05,2.45)
            x=112+(495+j*57)*p if j!=1 else 112+min(232,650*p)
            d.rounded_rectangle((x-13,y-11,x+13,y+11),5,fill=accent if j==1 else ink)
        tx(d,(102,388),"一条放慢，其他路径仍在推进",28)
        return
    q=s(t,2.5,3.2)
    mov=round(360*(1-q))
    w(canvas,phead,(58-mov,61,259,172))
    w(canvas,pbody,(58-mov,249,368,183))
    for j,(txt,col) in enumerate([("达到规模门槛",white),("独立第三方测试",white),("风险不可接受：可叫停",white)]):
        start=3.25+j*.75
        if t>=start:
            x=round(454+290*(1-s(t,start,start+.52)))
            card(d,(x,95+j*84,x+400,157+j*84),txt,ink if t>6.1 and j==2 else col,25,white if t>6.1 and j==2 else ink)
    if t>=6.6:
        q=s(t,6.6,7.5)
        if t>=7.5:
            z=s(t,7.5,8.3)
            cx=round(594+126*z)
            d.line((618,385,cx,399),fill=muted,width=3)
            d.ellipse((cx-7,391,cx+7,405),fill=accent)
        d.line((530,398,530+258*q,398),fill=accent,width=6)
        tx(d,(469,429),"部署决定权",37)
    if t>=8.5:
        q=s(t,8.5,9.7)
        wid=round(458*q)
        d.rectangle((458-wid,482,458+wid,536),fill=ink)
        if t>=9.3:tx(d,(332,489),"决定权留在人手中",28,white)
for idx,(fn,l) in enumerate([(cut01,11.9),(cut03,11.2),(cut04,10.0)]):
    proc=subprocess.Popen(["ffmpeg","-hide_banner","-loglevel","error","-y","-f","rawvideo","-pixel_format","rgb24","-video_size",f"{W}x{H}","-framerate",str(FPS),"-i","-","-c:v","libx264","-preset","fast","-crf","20","-pix_fmt","yuv420p","-movflags","+faststart",os.path.join(out,f"trial_{[1,3,4][idx]}.mp4")],stdin=subprocess.PIPE,creationflags=0x08000000)
    for j in range(round(l*FPS)):
        im=Image.new("RGB",(W,H),paper)
        ImageDraw.Draw(im).rectangle((0,0,W,8),fill=ink)
        fn(j/FPS,im)
        proc.stdin.write(im.tobytes())
    proc.stdin.close()
    if proc.wait():sys.exit(1)
