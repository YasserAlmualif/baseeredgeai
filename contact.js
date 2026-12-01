function inquiryPayload(form) {
  const {sector, ...inquiry} = Object.fromEntries(new FormData(form));
  if (sector) inquiry.message = 'Sector: ' + sector + '\n\n' + inquiry.message;
  return inquiry;
}
const form=document.getElementById('contact');const sectorField = form.elements.sector;
function updateMessageLimit() {
  const prefixLength = sectorField.value ? ('Sector: ' + sectorField.value + '\n\n').length : 0;
  form.elements.message.maxLength = 2000 - prefixLength;
  form.elements.message.setCustomValidity(form.elements.message.value.length > 2000 - prefixLength ? 'Please shorten your message to fit the selected sector.' : '');
}
sectorField.addEventListener('change', updateMessageLimit);
form.elements.message.addEventListener('input', updateMessageLimit);
form.addEventListener('submit',async event=>{event.preventDefault();const button=form.querySelector('button'),status=document.getElementById('status');button.disabled=true;status.textContent='Sending…';try{const reply=await fetch('https://dvaldagcmheqhzkrzozv.supabase.co/rest/v1/rpc/submit_cafe_inquiry',{method:'POST',headers:{apikey:'sb_publishable_H3RKxEcCYxrIcq_WiuChhw_XW-aLYVl','Content-Type':'application/json'},body:JSON.stringify(inquiryPayload(form))});if(!reply.ok)throw Error();form.reset();updateMessageLimit();status.textContent='Your message has been received.'}catch{status.textContent='Your message could not be sent. Please try again.'}finally{button.disabled=false}});
