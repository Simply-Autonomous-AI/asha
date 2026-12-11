# Prompt try 3 (on try 1, try 2 reverted): the ITEM reasons short, and the lines' order said once more.
import hashlib, json, sys
crit='modules/image_generation/critic.json'; man='modules/image_generation/module.json'
before=open(crit,'rb').read(); d=json.loads(before); p=d['prompt']
edits=[
 ("`ITEM <k>: met` or `ITEM <k>: not met`, a dash, and in a few words why.",
  "`ITEM <k>: met` or `ITEM <k>: not met`, a dash, and in at most twelve words why, said once."),
 ("Write BOX, ITEM, the verdict word and its colon exactly as shown, in capitals.",
  "Write BOX, ITEM, the verdict word and its colon exactly as shown, in capitals. Your reply is the SEEN line, the BOX lines, the ITEM lines and the verdict, in that order."),
]
for a,b in edits:
    if p.count(a)!=1: sys.exit(f'not found once: {a[:60]}')
    p=p.replace(a,b)
d['prompt']=p
after=(json.dumps(d,indent=2,ensure_ascii=False)+'\n').encode(); open(crit,'wb').write(after)
m=open(man).read(); o=hashlib.sha256(before).hexdigest(); n=hashlib.sha256(after).hexdigest()
line=f'"critic.json": "{o}"'
if line not in m: sys.exit('manifest line missing')
open(man,'w').write(m.replace(line,f'"critic.json": "{n}"')); print(o,'->',n)
