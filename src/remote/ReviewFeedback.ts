import type { FeedbackInput, PendingItem, PendingSummary } from './pendingTypes';

interface FeedbackIO {
  read:(id:string)=>FeedbackInput|undefined;
  save:(id:string,value?:FeedbackInput)=>void;
  online:()=>boolean;
  upload:(id:string,feedback:FeedbackInput)=>Promise<void>;
  get:(id:string)=>Promise<PendingItem>;
  ready:(chat:string)=>boolean;
  send:(id:string,feedback:FeedbackInput)=>Promise<void>;
  refresh:()=>void;
  changed:()=>void;
  error:(error:unknown)=>void;
}

// Upload independently of the model. Only a confirmed, unclaimed Mac record can start a turn.
export class ReviewFeedback {
  private uploading=new Set<string>();
  private dispatched=new Set<string>();
  private rows:PendingSummary[]=[];
  private running=false;
  private disposed=false;
  private timer?:ReturnType<typeof setTimeout>;
  constructor(private io:FeedbackIO) {}

  submit(id:string,feedback:FeedbackInput) {
    this.io.save(id,feedback);
    this.io.changed();
    this.upload(id,feedback);
  }

  private upload(id:string,feedback:FeedbackInput) {
    if (this.disposed || !this.io.online() || this.uploading.has(id)) return;
    this.uploading.add(id);
    void this.io.upload(id,feedback).then(()=>{
      // Keep the local copy until a list response includes the same receipt.
      if (!this.disposed) this.io.refresh();
    }).catch(error=>{
      if (!this.disposed) this.io.error(error);
    }).finally(()=>this.uploading.delete(id));
  }

  update(rows:PendingSummary[]) {
    this.rows=rows;
    for (const item of rows) {
      const local=this.io.read(item.id);
      if (local && item.feedback?.key===local.key) this.io.save(item.id);
      else if (local && !item.feedback) this.upload(item.id,local);
    }
    this.pump();
  }

  canRetry(key:string) {
    return !this.running && this.dispatched.has(key);
  }

  retry(key:string) {
    if (!this.canRetry(key)) return;
    this.dispatched.delete(key);
    this.pump();
  }

  private pump() {
    clearTimeout(this.timer);
    if (this.disposed || this.running || !this.io.online()) return;
    const queued=this.rows.filter(row=>row.feedback?.state==='queued' && !this.dispatched.has(row.feedback.key))
      .sort((a,b)=>a.feedback!.created-b.feedback!.created);
    const next=queued.find(row=>this.io.ready(row.feedback!.chat));
    if (!next) {
      if (queued.length) this.timer=setTimeout(()=>this.pump(),1000);
      return;
    }
    const {key,chat}=next.feedback!;
    this.running=true;
    void this.io.get(next.id).then(async data=>{
      if (this.disposed || !this.io.online() || !this.io.ready(chat)) return;
      if (data.feedback?.key!==key || data.feedback.chat!==chat || data.feedback.state!=='queued') {
        this.dispatched.add(key);
        this.io.refresh();
        return;
      }
      this.dispatched.add(key);
      await this.io.send(next.id,data.feedback);
      if (!this.disposed) this.io.refresh();
    }).catch(error=>{
      this.dispatched.add(key);
      if (!this.disposed) this.io.error(error);
    }).finally(()=>{
      this.running=false;
      if (!this.disposed) this.io.changed();
      if (!this.disposed && this.dispatched.has(key)) this.pump();
      else if (!this.disposed && this.io.online()) this.timer=setTimeout(()=>this.pump(),3000);
    });
  }

  dispose() {
    this.disposed=true;
    clearTimeout(this.timer);
  }
}
