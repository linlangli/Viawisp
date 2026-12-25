// Synthetic issuance evidence, never accepted from a workflow argument.
export function issued(source_id){
  return {source_id,admission:'published',publication_job:'test',delivery_sha256:'9'.repeat(64),
    source:{state:'online',received:5,malformed:0,candidates:5,duplicates:1,excluded:0,unique:4,
      isolated:1,tested:3,unreachable:1,filtered:0,passed:2,isolation_reasons:{kernel_config:1}}}
}
