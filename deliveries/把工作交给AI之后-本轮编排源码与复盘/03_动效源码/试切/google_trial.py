from PIL import Image, ImageDraw, ImageFont
import subprocess, sys, math, os
folder,out=sys.argv[1:]
header=Image.open(os.path.join(folder,"google-head.png")).convert("RGB").crop((250,112,1190,448))
body=Image.open(os.path.join(folder,"google-body.png")).convert("RGB").crop((390,150,1040,450))
excerpt=Image.open(os.path.join(folder,"google-body.png")).convert("RGB").crop((400,260,1040,310))
font=os.path.join(os.environ["WINDIR"],"Fonts","msyhbd.ttc")
def ft(n):return ImageFont.truetype(font,n)
def val(t,a,b):
    q=max(0,min(1,(t-a)/(b-a)))
    return q*q*(3-2*q)
def paste(im,img,box):
    x,y,w,h=map(round,box)
    im.paste(img.resize((w,h),Image.Resampling.LANCZOS),(x,y))
def panel(d,x,y,k,p):
    d.rounded_rectangle((x,y,x+205,y+140),13,fill="#e3ebdf",outline="#b9cbc1",width=2)
    if k==0:
        for i in range(4):
            for j in range(7):
                d.rectangle((x+17+24*j,y+12+21*i,x+34+24*j,y+29+21*i),fill="#386b60" if j<2+int(p*4) and i<3 else "#c1d4c8")
    else:
        d.line((x+30,y+58,x+175,y+58),fill="#a1b7a9",width=4)
        d.ellipse((x+13,y+47,x+35,y+69),fill="#36665a")
        d.ellipse((x+163,y+47,x+185,y+69),fill="#36665a")
        if k==2:
            d.line([(x+79,y+61),(x+91,y+73),(x+121,y+43)],fill="#ce532e",width=6)
        else:
            d.rectangle((x+70,y+38,x+135,y+77),outline="#ce532e",width=4)
    d.text((x+12,y+101),["矩阵分块 · 示意","人设定任务 · 示意","人验证结果 · 示意"][k],font=ft(17),fill="#20493f")
fps=24
proc=subprocess.Popen(["ffmpeg","-hide_banner","-loglevel","error","-y","-f","rawvideo","-pixel_format","rgb24","-video_size","960x540","-framerate",str(fps),"-i","-","-c:v","libx264","-preset","fast","-crf","20","-pix_fmt","yuv420p","-movflags","+faststart",out],stdin=subprocess.PIPE,creationflags=0x08000000)
for j in range(round(9.8*fps)):
    t=j/fps
    im=Image.new("RGB",(960,540),"#f1f0e6")
    d=ImageDraw.Draw(im)
    ink,accent="#17362f","#c45232"
    d.rectangle((0,0,960,8),fill=ink)
    d.text((58,38),"Google DeepMind    /    AlphaEvolve",font=ft(20),fill=ink)
    if t<4.65:
        s=val(t,.55,2.0)
        paste(im,header,(58,100-10*s,650-45*s,232-16*s))
        if t>=.85:
            k=val(t,.85,2.5)
            paste(im,body,(58,365-78*k,540,250-42*k))
            hy=365-78*k+(158/300)*(250-42*k)
            d.rectangle((72,hy,72+51*val(t,1.65,2.45),hy+3),fill=accent)
        if t>=1.85:
            q=val(t,1.85,2.65)
            x=round(762-120*q)
            d.rounded_rectangle((x,235,x+247,422),16,fill=accent)
            d.text((x+20,241),"23%",fill="#faf4df",font=ft(78))
            d.text((x+23,351),"单项算子提速",fill="#fff6e2",font=ft(24))
    else:
        p=val(t,4.65,6.8)
        d.text((59,76),"23%",fill=accent,font=ft(76))
        d.text((59,180),"单项算子提速",fill=ink,font=ft(21))
        for i,(x,y) in enumerate([(58,222),(362,202),(659,160)]):
            st=4.72+i*.57
            if t>=st: panel(d,x,y+int(36*(1-val(t,st,st+.55))),i,p)
        if t>=6.28:
            q=val(t,6.28,7)
            y=round(433+43*(1-q))
            paste(im,excerpt,(201,y,510,40))
            d.rectangle((208,y+37,208+49*val(t,6.8,7.9),y+39),fill=accent)
        if t>=8.7:
            w=round(960*val(t,8.7,9.2))
            d.rectangle((0,471,w,540),fill=ink)
            if t>=9.1:d.text((58,489),"能力前进，边界在哪里？",fill="#fff6e2",font=ft(27))
    proc.stdin.write(im.tobytes())
proc.stdin.close()
sys.exit(proc.wait())
