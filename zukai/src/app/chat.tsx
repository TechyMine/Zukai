import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { KeyboardAvoidingView, Modal, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { router, useLocalSearchParams } from 'expo-router';
import { fetch } from 'expo/fetch';
import { supabase } from '@/lib/supabase';

type Citation={n:number;quote:string;page_number?:number;section_title?:string};
type Message={role:string;content:string;citations?:Citation[]};
function Action({label,onPress}:{label:string;onPress:()=>void}){
  return <Pressable accessibilityRole="button" onPress={onPress} style={s.action}>
    <Text style={s.green}>{label}</Text>
  </Pressable>;
}

export default function Chat(){
  const {id,title}=useLocalSearchParams<{id:string;title:string}>();
  const [messages,setMessages]=useState<Message[]>([]);
  const [draft,setDraft]=useState('');
  const [language,setLanguage]=useState('english');
  const [source,setSource]=useState<Citation>();
  const [status,setStatus]=useState('');
  const [busy,setBusy]=useState(false);
  const active=useRef<AbortController|null>(null);
  const scroll=useRef<React.ComponentRef<typeof ScrollView>>(null);

  async function ask(question?:string){
    if(active.current) return;
    const controller=new AbortController();
    active.current=controller;
    setBusy(true);
    setStatus(question?'Searching the document…':'Loading history…');
    try{
      const {data:{session}}=await supabase.auth.getSession();
      if(!session) throw new Error('Sign in again to continue.');
      const res=await fetch(process.env.EXPO_PUBLIC_WORKER_URL+'/api/v1/chat/stream',{
        method:'POST',headers:{Authorization:'Bearer '+session.access_token,'Content-Type':'application/json'},
        body:JSON.stringify({documentId:id,question,language}),signal:controller.signal
      });
      if(!res.ok) throw new Error(res.status===409?'This document has no indexed text yet.':
        res.status===429?'Quota paused. Retry in '+res.headers.get('retry-after')+'s.':'Could not open chat. Try again.');
      if(!question){
        setMessages((await res.json()).history);
      } else {
        const before=[...messages,{role:'user',content:question}];
        setDraft('');
        setMessages(before);
        const reader=res.body!.getReader();
        const decoder=new TextDecoder();
        let pending='',content='';
        let citations:Citation[]=[];
        while(true){
          const {value,done}=await reader.read();
          if(done) break;
          const lines=(pending+decoder.decode(value,{stream:true})).split('\n');
          pending=lines.pop()!;
          for(const line of lines){
            if(!line.startsWith('data:')) continue;
            const event=JSON.parse(line.slice(5));
            if(event.error) throw new Error('Reply interrupted. Retry your question.');
            if(event.citations) citations=event.citations;
            content+=event.delta||'';
            setStatus('Using '+citations.length+' excerpts');
            setMessages([...before,{role:'assistant',content,citations}]);
          }
        }
      }
      setStatus('');
    }catch(error){
      if(question) setDraft(question);
      setStatus(controller.signal.aborted?'Stopped':error instanceof Error?error.message:'Connection failed');
    }finally{
      active.current=null;
      setBusy(false);
    }
  }
  const loadHistory=useEffectEvent(()=>void ask());
  useEffect(()=>{
    const timer=setTimeout(()=>loadHistory(),0);
    return ()=>{clearTimeout(timer);active.current?.abort()};
  },[id]);

  return <SafeAreaView style={s.root}>
    <KeyboardAvoidingView style={{flex:1}} behavior="padding">
      <View style={s.row}>
        <Action label="‹ Audio" onPress={()=>router.back()}/>
        <Text style={[s.body,{flex:1}]} numberOfLines={1}>{title}</Text>
        <Action label={language==='english'?'EN':'HINGLISH'} onPress={()=>setLanguage(language==='english'?'hinglish':'english')}/>
      </View>
      <ScrollView ref={scroll} contentContainerStyle={{padding:16,gap:14}} onContentSizeChange={()=>scroll.current?.scrollToEnd()}>
        {!messages.length && !busy && <>
          <Text style={s.heading}>Ask about {title}</Text>
          {['Summarize the key points','Explain the first section simply','Quiz me on the main ideas','Which terms should I remember?'].map(q=>
            <Action key={q} label={q} onPress={()=>void ask(q+' in '+title)}/>)}
        </>}
        {messages.map((m,i)=><View key={i} style={[s.card,m.role==='user' && {marginLeft:42,backgroundColor:'#203226'}]}>
          <Text selectable style={s.body}>{m.content}</Text>
          <View style={[s.row,{flexWrap:'wrap'}]}>
            {m.citations?.map(c=><Action key={c.n} label={'['+c.n+']'+(c.page_number?' p.'+c.page_number:'')} onPress={()=>setSource(c)}/>)}
            {m.role==='user' && !busy && <>
              <Action label="Edit" onPress={()=>setDraft(m.content)}/>
              <Action label="Retry" onPress={()=>void ask(m.content)}/>
            </>}
          </View>
        </View>)}
      </ScrollView>
      {!!status && <Text style={s.status}>{status}</Text>}
      <View style={s.row}>
        <TextInput multiline maxLength={3000} editable={!busy} placeholder="Ask this document" placeholderTextColor="#999"
          style={[s.body,s.card,{flex:1,maxHeight:140}]} value={draft} onChangeText={setDraft}/>
        <Action label={busy?'Stop':'Send'} onPress={()=>busy?active.current?.abort():draft.trim() && void ask(draft.trim())}/>
      </View>
    </KeyboardAvoidingView>
    <Modal visible={!!source} transparent animationType="slide" onRequestClose={()=>setSource(undefined)}>
      <View style={{flex:1,justifyContent:'flex-end',backgroundColor:'#0009'}}>
        <View style={[s.card,{maxHeight:'80%',paddingBottom:36}]}>
          <Action label="Close excerpt" onPress={()=>setSource(undefined)}/>
          <Text style={s.status}>{source?.section_title || 'Source'} {source?.page_number}</Text>
          <ScrollView style={{backgroundColor:'#121212'}}><Text selectable style={[s.body,{padding:16}]}>{source?.quote}</Text></ScrollView>
          <Action label="Ask about this excerpt" onPress={()=>{setDraft('Explain this passage: '+source?.quote.slice(0,500));setSource(undefined)}}/>
        </View>
      </View>
    </Modal>
  </SafeAreaView>;
}
const s=StyleSheet.create({
  root:{flex:1,backgroundColor:'#121212'},
  row:{flexDirection:'row',alignItems:'center',paddingHorizontal:6},
  card:{backgroundColor:'#1A1D1F',borderWidth:1,borderColor:'#2A2E33',borderRadius:16,padding:14},
  heading:{fontSize:24,fontWeight:'600',color:'white'},
  action:{minHeight:48,paddingHorizontal:12,justifyContent:'center'},
  green:{color:'#82D486',fontWeight:'600'},
  body:{color:'#F3F5F4',fontSize:16,lineHeight:24},
  status:{fontFamily:'monospace',color:'#C4CBC8',padding:12}
});
