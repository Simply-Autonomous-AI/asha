# Prompt try 2 (on try 1): each line once, short reasons, nothing after the verdict (image-generation R48 (l) (2)).
import hashlib, json, sys
crit='modules/image_generation/critic.json'; man='modules/image_generation/module.json'
before=open(crit,'rb').read(); d=json.loads(before); p=d['prompt']
edits=[
 ("`ITEM <k>: met` or `ITEM <k>: not met`, a dash, and in a few words why.",
  "`ITEM <k>: met` or `ITEM <k>: not met`, a dash, and in at most twelve words why."),
 ("Write BOX, ITEM, the verdict word and its colon exactly as shown, in capitals.",
  "Write BOX, ITEM, the verdict word and its colon exactly as shown, in capitals. Write each line once and say each thing once; the verdict is your last line, and nothing follows it."),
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
