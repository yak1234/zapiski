const lines=require('node:readline').createInterface({input:process.stdin});
lines.on('line',line=>{
  const {id,method,params}=JSON.parse(line);
  if(id==null)return;
  const result=method==='initialize'?{protocolVersion:params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}}:
    method==='tools/list'?{tools:[{name:'echo',description:'Echo supplied text',inputSchema:{type:'object',properties:{text:{type:'string'}}}}]}:
    {content:[{type:'text',text:params.arguments.text}]};
  console.log(JSON.stringify({jsonrpc:'2.0',id,result}));
});
