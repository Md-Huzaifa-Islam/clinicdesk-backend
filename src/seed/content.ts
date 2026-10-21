/** Synthetic clinical content for the seed. No real patients, no real records. */

export const PROVIDERS = [
  {
    key: 'patel',
    name: 'Dr. Maya Patel',
    email: 'doctor@clinicdesk.dev',
    specialty: 'Family Medicine',
    color: '#2563eb',
    bio: 'Family physician with a focus on preventive care and chronic disease management.',
    days: [1, 2, 3, 4, 5],
    start: '08:30',
    end: '17:00',
    breakStart: '12:30',
    breakEnd: '13:30',
  },
  {
    key: 'okafor',
    name: 'Dr. James Okafor',
    email: 'okafor@clinicdesk.dev',
    specialty: 'Internal Medicine',
    color: '#0d9488',
    bio: 'Internist caring for adults with diabetes, hypertension and heart disease.',
    days: [1, 2, 3, 4, 5],
    start: '09:00',
    end: '17:30',
    breakStart: '13:00',
    breakEnd: '14:00',
  },
  {
    key: 'alvarez',
    name: 'Dr. Sofia Alvarez',
    email: 'alvarez@clinicdesk.dev',
    specialty: 'Pediatrics',
    color: '#db2777',
    bio: 'Pediatrician for newborns through teens; well-child visits and vaccines.',
    days: [1, 2, 3, 4],
    start: '08:00',
    end: '16:00',
    breakStart: '12:00',
    breakEnd: '12:45',
  },
  {
    key: 'brooks',
    name: 'Dr. Lena Brooks, PsyD',
    email: 'brooks@clinicdesk.dev',
    specialty: 'Behavioral Health',
    color: '#7c3aed',
    bio: 'Clinical psychologist offering therapy for anxiety, depression and stress, in person or by video.',
    days: [2, 3, 4, 5, 6],
    start: '10:00',
    end: '18:00',
    breakStart: '13:30',
    breakEnd: '14:15',
  },
] as const;

export type ProviderKey = (typeof PROVIDERS)[number]['key'];

export const SERVICES: {
  key: string;
  name: string;
  description: string;
  durationMin: number;
  bufferMin: number;
  mode: 'IN_PERSON' | 'TELEHEALTH' | 'BOTH';
  providers: ProviderKey[];
  weight: number;
}[] = [
  {
    key: 'physical',
    name: 'Annual physical',
    description: 'Yearly check-up, screenings and preventive care.',
    durationMin: 40,
    bufferMin: 10,
    mode: 'IN_PERSON',
    providers: ['patel', 'okafor'],
    weight: 3,
  },
  {
    key: 'sick',
    name: 'Sick visit',
    description: 'New symptoms: cough, fever, sore throat, rash, pain.',
    durationMin: 20,
    bufferMin: 5,
    mode: 'BOTH',
    providers: ['patel', 'okafor', 'alvarez'],
    weight: 5,
  },
  {
    key: 'followup',
    name: 'Follow-up visit',
    description: 'Check in on a condition, results or a treatment plan.',
    durationMin: 20,
    bufferMin: 5,
    mode: 'BOTH',
    providers: ['patel', 'okafor', 'alvarez'],
    weight: 4,
  },
  {
    key: 'checkin',
    name: 'Telehealth check-in',
    description: 'Short video visit for medication refills and quick questions.',
    durationMin: 15,
    bufferMin: 0,
    mode: 'TELEHEALTH',
    providers: ['patel', 'okafor'],
    weight: 2,
  },
  {
    key: 'wellchild',
    name: 'Well-child visit',
    description: 'Growth, development and vaccines for children and teens.',
    durationMin: 30,
    bufferMin: 10,
    mode: 'IN_PERSON',
    providers: ['alvarez'],
    weight: 2,
  },
  {
    key: 'therapy',
    name: 'Behavioral health session',
    description: 'Counseling for anxiety, depression or stress.',
    durationMin: 50,
    bufferMin: 10,
    mode: 'BOTH',
    providers: ['brooks'],
    weight: 3,
  },
];

export interface SoapTemplate {
  reason: string;
  subjective: string;
  objective: string;
  assessment: string;
  plan: string;
  summary: string;
  recall?: { months: number; note: string };
}

export const SOAP: Record<string, SoapTemplate[]> = {
  physical: [
    {
      reason: 'Annual exam',
      subjective:
        'Here for yearly physical. No new complaints. Exercises 2-3 times a week. Non-smoker.',
      objective: 'BP 122/78, HR 68, BMI 26.1. Heart RRR, lungs clear. Abdomen soft, non-tender.',
      assessment: 'Healthy adult. Overweight (BMI 26).',
      plan: 'Fasting lipid panel and A1c. Flu vaccine given. Discussed diet and activity goals.',
      summary:
        'Your physical went well. We drew blood for cholesterol and sugar tests and gave you a flu shot. Aim for 150 minutes of activity a week. We will message you with results.',
      recall: { months: 12, note: 'Annual physical due' },
    },
    {
      reason: 'Yearly check-up',
      subjective: 'Annual visit. Reports occasional heartburn after large meals. Sleeps 6 hours.',
      objective: 'BP 130/84, HR 74. Exam unremarkable. Mild epigastric tenderness, no guarding.',
      assessment: 'Elevated blood pressure reading. GERD symptoms.',
      plan: 'Home BP log for 2 weeks. Lifestyle changes for reflux; OTC famotidine as needed. CBC, CMP.',
      summary:
        'Your blood pressure was a little high today. Please check it at home twice a day for two weeks and send us the numbers. Avoid late, heavy meals for the heartburn.',
      recall: { months: 3, note: 'Recheck blood pressure' },
    },
  ],
  sick: [
    {
      reason: 'Sore throat and fever',
      subjective: 'Sore throat x3 days, fever to 101F, no cough.',
      objective: 'T 38.2C. Tonsillar exudate, tender anterior nodes. Rapid strep positive.',
      assessment: 'Streptococcal pharyngitis.',
      plan: 'Amoxicillin 500 mg BID x10 days. Fluids, rest, return if not better in 48-72 h.',
      summary:
        'You have strep throat. Take the antibiotic twice a day for all 10 days, even when you feel better. Drink plenty of fluids. Call us if you are not improving in 2-3 days.',
    },
    {
      reason: 'Cough and congestion',
      subjective: 'Cough and nasal congestion x5 days. Mild fatigue. No shortness of breath.',
      objective: 'Afebrile. Mild nasal congestion. Lungs clear, no wheeze. SpO2 98%.',
      assessment: 'Viral upper respiratory infection.',
      plan: 'Supportive care: fluids, saline rinses, honey for cough. Return if fever or worsening.',
      summary:
        'This looks like a cold caused by a virus, so antibiotics will not help. Rest, fluids, saline nose rinses and honey for the cough. Let us know if you get a fever or trouble breathing.',
    },
    {
      reason: 'Itchy rash',
      subjective: 'Itchy rash on forearms x1 week after gardening.',
      objective: 'Linear vesicular lesions on both forearms. No signs of infection.',
      assessment: 'Contact dermatitis, likely plant-related.',
      plan: 'Hydrocortisone 1% cream BID, oral antihistamine at night. Avoid exposure.',
      summary:
        'Your rash is a skin reaction to a plant. Use the hydrocortisone cream twice a day and an antihistamine at night for itching. Wear gloves and long sleeves when gardening.',
    },
    {
      reason: 'Ear pain',
      subjective: 'Left ear pain x2 days after a cold.',
      objective: 'T 37.8C. Left TM bulging and erythematous.',
      assessment: 'Acute otitis media, left.',
      plan: 'Amoxicillin x7 days. Ibuprofen for pain.',
      summary:
        'You have a middle ear infection on the left. Take the antibiotic for 7 days and ibuprofen for pain. Call us if the pain gets worse.',
    },
  ],
  followup: [
    {
      reason: 'Diabetes follow-up',
      subjective:
        'Following up on type 2 diabetes. Taking metformin daily. Occasional missed doses.',
      objective: 'BP 128/80. A1c 7.4% (was 7.9%). Foot exam normal.',
      assessment: 'Type 2 diabetes, improving control.',
      plan: 'Continue metformin 1000 mg BID. Diabetes education referral. Recheck A1c in 3 months.',
      summary:
        'Your A1c improved from 7.9 to 7.4, nice work. Keep taking metformin twice a day. We referred you to diabetes education. We will recheck your A1c in 3 months.',
      recall: { months: 3, note: 'A1c recheck' },
    },
    {
      reason: 'Blood pressure follow-up',
      subjective: 'Home BP readings average 138/86. No headaches or chest pain.',
      objective: 'BP 136/88, HR 72.',
      assessment: 'Essential hypertension, not at goal.',
      plan: 'Start lisinopril 10 mg daily. BMP in 2 weeks. Low-sodium diet.',
      summary:
        'Your blood pressure is still above goal, so we are starting lisinopril once a day. Please get a blood test in 2 weeks. Try to keep salt low.',
      recall: { months: 1, note: 'BP check after starting lisinopril' },
    },
    {
      reason: 'Review lab results',
      subjective: 'Here to review labs. Feels well.',
      objective: 'LDL 162, HDL 44, TG 190. A1c 5.6%.',
      assessment: 'Hyperlipidemia.',
      plan: 'Start atorvastatin 20 mg nightly. Diet changes. Repeat lipids in 3 months.',
      summary:
        'Your LDL ("bad") cholesterol is high. We started atorvastatin, one pill at night. We will repeat the test in 3 months.',
      recall: { months: 3, note: 'Repeat lipid panel' },
    },
  ],
  checkin: [
    {
      reason: 'Medication refill',
      subjective: 'Needs refill of maintenance medication. No side effects.',
      objective: 'Video visit. Appears well, speaking full sentences.',
      assessment: 'Stable chronic condition.',
      plan: 'Refill sent for 90 days.',
      summary: 'We sent your refill to your pharmacy for 90 days.',
    },
    {
      reason: 'Question about side effects',
      subjective: 'Mild nausea since starting new medication last week.',
      objective: 'Video visit. No distress.',
      assessment: 'Medication side effect, mild.',
      plan: 'Take with food. Reassess in 2 weeks.',
      summary:
        'Take your medication with food to help the nausea. Message us in 2 weeks if it is not better.',
    },
  ],
  wellchild: [
    {
      reason: 'Well-child check',
      subjective: 'Parent reports normal development, eating and sleeping well.',
      objective: 'Growth along the 60th percentile. Exam normal. Development on track.',
      assessment: 'Healthy child.',
      plan: 'Vaccines per schedule given. Next well visit in 1 year.',
      summary:
        'Your child is growing and developing well. Vaccines were given today. Mild fever or soreness is normal for a day or two.',
      recall: { months: 12, note: 'Next well-child visit' },
    },
  ],
  therapy: [
    {
      reason: 'Anxiety',
      subjective: 'Reports work-related stress, trouble sleeping, racing thoughts. GAD-7 = 11.',
      objective: 'Alert, cooperative, anxious affect, linear thought process. No SI/HI.',
      assessment: 'Generalized anxiety disorder, moderate.',
      plan: 'Weekly CBT. Sleep hygiene handout. Breathing exercise practice daily.',
      summary:
        'We talked about stress and sleep. Practice the breathing exercise once a day and try the sleep tips. See you next week.',
    },
    {
      reason: 'Low mood',
      subjective: 'Low mood and low energy for a month. PHQ-9 = 9.',
      objective: 'Euthymic to mildly depressed affect. Good insight. No SI.',
      assessment: 'Mild depressive episode.',
      plan: 'Behavioral activation plan. Follow up in 2 weeks.',
      summary:
        'We made a plan to add small enjoyable activities to your week. Let us know how it goes; we will meet again in 2 weeks.',
    },
  ],
};

export const MESSAGE_THREADS = [
  {
    subject: 'Question about my test results',
    patient:
      'I saw my lab results were posted. Is the cholesterol number something to worry about?',
    staff:
      'Thanks for reaching out. Dr. {provider} reviewed them and would like to discuss at your follow-up. Nothing urgent.',
  },
  {
    subject: 'Prescription refill',
    patient:
      'I am almost out of my blood pressure medication. Can you send a refill to my pharmacy?',
    staff: 'We sent the refill to your pharmacy on file. It should be ready this afternoon.',
  },
  {
    subject: 'Rescheduling',
    patient: 'I have a work conflict on the day of my appointment. Can I move it to next week?',
    staff:
      'No problem. You can reschedule in the portal under Appointments, or reply here with a time that works.',
  },
  {
    subject: 'Side effects from new medication',
    patient:
      'Since starting the new medication I have a mild headache in the mornings. Is that normal?',
    staff:
      'Mild headaches can happen in the first week. Take it with breakfast and drink water. If it lasts more than a week, let us know.',
  },
  {
    subject: 'School form',
    patient: 'My child needs a physical form for school sports. Can you fill it out?',
    staff:
      'Yes, please upload the form under Documents and we will have it ready in 2 business days.',
  },
  {
    subject: 'Insurance update',
    patient: 'I changed insurance this month. Where do I update it?',
    staff:
      'You can update it under Profile in the portal. Please also upload a photo of the new card under Documents.',
  },
  {
    subject: 'Feeling better',
    patient: 'Just wanted to let you know the antibiotic worked. Thank you!',
    staff: 'Great to hear. Please finish the full course.',
  },
  {
    subject: 'Telehealth visit link',
    patient: 'Where do I find the link for my video visit tomorrow?',
    staff: 'The Join visit button appears on your appointment 10 minutes before the start.',
  },
];

export const LAB_PANELS = [
  {
    name: 'Comprehensive metabolic panel',
    rows: [
      ['Glucose', '92 mg/dL', '70-99'],
      ['Creatinine', '0.9 mg/dL', '0.6-1.2'],
      ['Sodium', '139 mmol/L', '135-145'],
      ['Potassium', '4.1 mmol/L', '3.5-5.1'],
      ['ALT', '24 U/L', '7-56'],
    ],
  },
  {
    name: 'Lipid panel',
    rows: [
      ['Total cholesterol', '214 mg/dL', '<200'],
      ['LDL', '138 mg/dL', '<100'],
      ['HDL', '52 mg/dL', '>40'],
      ['Triglycerides', '120 mg/dL', '<150'],
    ],
  },
  { name: 'Hemoglobin A1c', rows: [['Hemoglobin A1c', '6.1 %', '<5.7']] },
  {
    name: 'Complete blood count',
    rows: [
      ['WBC', '6.8 K/uL', '4.0-11.0'],
      ['Hemoglobin', '13.9 g/dL', '12.0-17.5'],
      ['Platelets', '255 K/uL', '150-400'],
    ],
  },
];

export const DENIED_PROBE_REASON = 'Opened from a shared link; no care relationship';
export const BREAK_GLASS_REASON =
  'Patient brought in unresponsive after a fall; need medication and allergy list';
