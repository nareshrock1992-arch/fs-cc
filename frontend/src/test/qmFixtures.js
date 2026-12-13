// QM1 test fixtures: the approved mockup form and answers (total 70 %).
// The mockup form: A 20 %, B 50 %, C 30 %.
export const MOCK_DEF = {
  sections: [
    { id: 's1', title: 'Greeting and identification', weight: 20, questions: [
      { id: 'q1', text: 'Greeted with the company name and own name', help: '', type: 'yes_no', allowNa: true, critical: false },
      { id: 'q2', text: "Verified the caller's identity", help: 'Employee ID or registered mobile number.', type: 'yes_no', allowNa: false, critical: true },
    ] },
    { id: 's2', title: 'Understanding and resolution', weight: 50, questions: [
      { id: 'q3', text: 'Understood the problem without making the caller repeat it', help: '', type: 'scale', allowNa: false, critical: false },
      { id: 'q4', text: 'Gave correct, complete information', help: 'Take 2 points off for each fact that was wrong or missing.', type: 'points', maxPoints: 10, allowNa: false, critical: false },
      { id: 'q5', text: 'Logged a ticket in the right SAP category', help: '', type: 'yes_no', allowNa: true, critical: false },
    ] },
    { id: 's3', title: 'Closing', weight: 30, questions: [
      { id: 'q6', text: 'Summarised the next steps and the ticket number', help: '', type: 'scale', allowNa: false, critical: false },
      { id: 'q7', text: 'Asked if there was anything else', help: '', type: 'yes_no', allowNa: true, critical: false },
    ] },
  ],
};
export const MOCK_ANSWERS = [
  { questionId: 'q1', value: 'yes' }, { questionId: 'q2', value: 'yes' },
  { questionId: 'q3', value: 4 }, { questionId: 'q4', value: 8 }, { questionId: 'q5', value: 'na' },
  { questionId: 'q6', value: 4 }, { questionId: 'q7', value: 'no' },
];
