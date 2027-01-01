import type {
  CountryAdaptation,
  DosingRegimen,
  LocalizedMedicationFields,
  MedicationRecord,
  MedicationWarningRow,
  NumericDosingLimits,
  StructuredPosology,
} from '../types/pharmacology.ts';
import {
  deterministicParseInternationalPosology,
  extractStructuredConcentrationsFromTexts,
} from './structuredPharmacologyAnalyzer.ts';

interface EnSeedFields {
  normalizedName: string;
  drugType: string;
  atcDescription: string;
  indications: string;
  whoEmlNotes: string;
  pediatricSummary: string;
  pediatricWeightLabel: string;
  pediatricRenalAdjustment: string;
  adultSummary: string;
  adultStandardDose: string;
  adultMaxDaily: string;
  adultRenalAdjustment: string;
  adultHepaticAdjustment: string;
  routes: string[];
  contraindications: string[];
  warnings: string[];
  veBrands: string[];
  veStatus: CountryAdaptation['formularyStatus'];
  veNotes: string;
}

const EN_AND_VE_MAP: Record<string, EnSeedFields> = {
  '723': {
    normalizedName: 'Amoxicillin',
    drugType: 'Beta-lactam Antibiotic (Aminopenicillin)',
    atcDescription: 'Penicillins with extended spectrum',
    indications: 'Treatment of bacterial infections caused by susceptible strains: acute otitis media, streptococcal pharyngotonsillitis, acute bacterial sinusitis, mild-to-moderate community-acquired pneumonia, uncomplicated UTI, and H. pylori eradication (combination therapy).',
    whoEmlNotes: 'First-choice Access group antibiotic (WHO AWaRe) for acute respiratory infections and otitis media in children and adults.',
    pediatricSummary: 'Standard dose 40–50 mg/kg/day divided every 8–12 h. For acute otitis media or resistant S. pneumoniae pneumonia: high-dose 80–90 mg/kg/day divided every 12 h.',
    pediatricWeightLabel: '40–90 mg/kg/day',
    pediatricRenalAdjustment: 'GFR 10–30 mL/min: 15 mg/kg every 12 h; GFR < 10 mL/min: 15 mg/kg every 24 h.',
    adultSummary: 'Mild-to-moderate infections: 500 mg every 12 h or 250 mg every 8 h. Severe or lower respiratory infections: 875 mg every 12 h or 500 mg every 8 h.',
    adultStandardDose: '500 mg q8h or 875 mg q12h',
    adultMaxDaily: '3000 mg/day (up to 4000 mg/day in selected indications)',
    adultRenalAdjustment: 'GFR 10–30 mL/min: 250–500 mg q12h. GFR < 10 mL/min: 250–500 mg q24h. Post-hemodialysis supplemental dose.',
    adultHepaticAdjustment: 'No initial adjustment required; monitor liver enzymes during prolonged therapy.',
    routes: ['Oral'],
    contraindications: [
      'Known hypersensitivity to amoxicillin, penicillins, or excipients.',
      'History of severe anaphylaxis or Stevens-Johnson syndrome to beta-lactams.',
      'Infectious mononucleosis (high risk of non-allergic maculopapular rash).',
    ],
    warnings: [
      'Clostridioides difficile-associated diarrhea may occur up to 2 months post-treatment.',
      'Adjust dosing interval in severe renal impairment to prevent drug accumulation.',
    ],
    veBrands: ['Amoxival', 'Trimoxal', 'Amoxiduo', 'Amoxicilina Genven'],
    veStatus: 'LNME / SPNS Obligatorio',
    veNotes: 'Incluido en la Lista Nacional de Medicamentos Esenciales (LNME/MPPS) y petitorio IVSS bajo prescripción por principio activo (DCI). Verificar Registro Sanitario E.F. vigente en INHRR.',
  },
  '161': {
    normalizedName: 'Acetaminophen (Paracetamol)',
    drugType: 'Non-opioid Analgesic / Antipyretic',
    atcDescription: 'Anilides — Analgesics and antipyretics',
    indications: 'Symptomatic treatment of fever and relief of mild-to-moderate acute or chronic pain (headache, dental pain, myalgia, osteoarthritis, multimodal postoperative analgesia).',
    whoEmlNotes: 'Core essential medicine for fever and mild-to-moderate pain management across all age groups.',
    pediatricSummary: '10–15 mg/kg/dose every 4–6 hours orally or rectally. Do not exceed 5 doses in 24 hours or 75 mg/kg/day (max 4000 mg/day in adolescents ≥ 50 kg).',
    pediatricWeightLabel: '40–60 mg/kg/day (max 75 mg/kg/day)',
    pediatricRenalAdjustment: 'GFR 10–50 mL/min: every 6 h. GFR < 10 mL/min: every 8 h.',
    adultSummary: '500 mg to 1000 mg every 4–6 hours as needed. In chronic liver disease, malnutrition, or chronic alcohol use, limit maximum daily dose to 2000 mg/day.',
    adultStandardDose: '500–1000 mg every 6 hours',
    adultMaxDaily: '4000 mg/day (2000 mg/day if hepatic risk)',
    adultRenalAdjustment: 'GFR < 10 mL/min: extend interval to every 8 hours.',
    adultHepaticAdjustment: 'Avoid in severe hepatic failure (Child-Pugh C); limit to ≤ 2 g/day in compensated liver disease.',
    routes: ['Oral', 'Intravenous (IV)', 'Rectal'],
    contraindications: [
      'Severe hepatocellular insufficiency or decompensated acute viral hepatitis.',
      'Hypersensitivity to acetaminophen or formulation excipients.',
    ],
    warnings: [
      'Risk of acute fulminant hepatotoxicity in overdose (> 7.5–10 g in adults or > 150 mg/kg in children). Antidote: N-acetylcysteine.',
      'Always check OTC combination products to avoid accidental dose duplication.',
    ],
    veBrands: ['Atamel', 'Tachipirin', 'Tempra', 'Apiretal', 'Acetaminofén Calox'],
    veStatus: 'LNME / SPNS Obligatorio',
    veNotes: 'Esencial en LNME (MPPS) y FTN en tabletas 500 mg, gotas/jarabe pediátrico y solución IV hospitalaria. Verificar registro E.F. en INHRR.',
  },
  '5640': {
    normalizedName: 'Ibuprofen',
    drugType: 'Nonsteroidal Anti-inflammatory Drug (NSAID — Propionic acid derivative)',
    atcDescription: 'Antiinflammatory and antirheumatic products, non-steroids',
    indications: 'Acute and chronic inflammatory pain (rheumatoid arthritis, osteoarthritis, primary dysmenorrhea, migraine), fever in patients > 6 months, and IV patent ductus arteriosus closure in preterm neonates.',
    whoEmlNotes: 'Included in WHO EMLc for inflammatory pain, fever (> 3 months), and neonatal PDA closure (IV).',
    pediatricSummary: '5–10 mg/kg/dose every 6–8 hours (20–30 mg/kg/day; up to 40 mg/kg/day in juvenile idiopathic arthritis). Avoid routine use under 6 months.',
    pediatricWeightLabel: '20–30 mg/kg/day (max 40 mg/kg/day)',
    pediatricRenalAdjustment: 'Avoid in acute dehydration or GFR < 30 mL/min due to prerenal AKI risk.',
    adultSummary: 'Analgesia/antipyresis: 400 mg every 6–8 h (max 1200 mg/day OTC). Inflammatory conditions: 400–800 mg every 8 h (max 2400–3200 mg/day supervised).',
    adultStandardDose: '400 mg q6–8h (inflammatory: 600 mg q8h)',
    adultMaxDaily: '2400 mg/day (3200 mg/day inpatient max)',
    adultRenalAdjustment: 'Contraindicated if GFR < 30 mL/min. Use caution in GFR 30–60 mL/min.',
    adultHepaticAdjustment: 'Avoid in decompensated cirrhosis (Child-Pugh C).',
    routes: ['Oral', 'Intravenous (IV)', 'Topical (gel)'],
    contraindications: [
      'Active peptic ulcer or history of NSAID-related GI bleeding/perforation.',
      'Third trimester of pregnancy (premature ductus arteriosus closure risk).',
      'Severe renal failure (GFR < 30 mL/min), severe heart failure (NYHA III–IV), or severe hepatic cirrhosis.',
    ],
    warnings: [
      'Avoid in dehydrated children (acute gastroenteritis) due to acute kidney injury risk.',
      'Chronic therapy increases cardiovascular thrombotic and GI bleeding risk.',
    ],
    veBrands: ['Brugesic', 'Motrin', 'Advil', 'Ibufen', 'Ibuprofeno Leti'],
    veStatus: 'LNME / SPNS Obligatorio',
    veNotes: 'Incluido en LNME/FTN Venezuela en tabletas 400 mg y suspensión pediátrica 100 mg/5 mL. Control sanitario INHRR/SACS.',
  },
  '6809': {
    normalizedName: 'Metformin',
    drugType: 'Oral Antidiabetic (Biguanide)',
    atcDescription: 'Blood glucose lowering drugs, excl. insulins — Biguanides',
    indications: 'First-line therapy for Type 2 Diabetes Mellitus in adults and pediatric patients ≥ 10 years, as monotherapy or combined with insulin/oral agents. Off-label use in insulin-resistant PCOS.',
    whoEmlNotes: 'Global first-line WHO essential therapy for Type 2 Diabetes due to efficacy, CV safety, and low hypoglycemia risk.',
    pediatricSummary: 'Approved for children ≥ 10 years with T2DM: start 500 mg twice daily with meals, titrate weekly up to max 2000 mg/day.',
    pediatricWeightLabel: 'Fixed age-based dosing (≥ 10 years)',
    pediatricRenalAdjustment: 'Contraindicated if eGFR < 30 mL/min/1.73m².',
    adultSummary: 'IR: start 500 mg 1–2x/day or 850 mg once daily with meals; increase by 500 mg weekly as tolerated. XR: start 500 mg once daily with evening meal.',
    adultStandardDose: '850 mg q12h or 1000 mg q12h',
    adultMaxDaily: '2550 mg/day (IR) / 2000 mg/day (XR)',
    adultRenalAdjustment: 'eGFR ≥ 45: full dose. eGFR 30–44: do not initiate; reduce existing dose by 50%. eGFR < 30: contraindicated.',
    adultHepaticAdjustment: 'Avoid in clinical hepatic insufficiency due to lactic acidosis risk.',
    routes: ['Oral'],
    contraindications: [
      'Severe renal impairment (eGFR < 30 mL/min/1.73m²).',
      'Acute or chronic metabolic acidosis, including diabetic ketoacidosis.',
      'Acute tissue hypoxia (sepsis, shock, decompensated heart or respiratory failure).',
    ],
    warnings: [
      'Hold before/at iodinated contrast procedures if eGFR 30–60 or hepatic/alcohol risk; recheck renal function in 48 h.',
      'Long-term use (> 4 years) may reduce vitamin B12 absorption.',
    ],
    veBrands: ['Glafornil', 'Glucofage', 'Diaformina', 'Metformina Calox'],
    veStatus: 'LNME / SPNS Obligatorio',
    veNotes: 'Fármaco esencial en LNME (MPPS) e IVSS (500 mg, 850 mg y 1000 mg) para programas de atención crónica metabólica.',
  },
  '7646': {
    normalizedName: 'Omeprazole',
    drugType: 'Proton Pump Inhibitor (PPI)',
    atcDescription: 'Drugs for peptic ulcer and gastro-oesophageal reflux disease — PPIs',
    indications: 'Gastroesophageal reflux disease (GERD), erosive esophagitis, gastric/duodenal ulcer, H. pylori eradication, Zollinger-Ellison syndrome, and NSAID ulcer prophylaxis.',
    whoEmlNotes: 'Reference WHO essential PPI for adults and children with acid-peptic disease.',
    pediatricSummary: '1–2 mg/kg/day (typical ~1 mg/kg/day) given once daily 30 minutes before breakfast.',
    pediatricWeightLabel: '1–2 mg/kg/day',
    pediatricRenalAdjustment: 'No dose adjustment required.',
    adultSummary: 'GERD/Duodenal ulcer: 20 mg/day for 4–8 weeks. Severe esophagitis/Gastric ulcer: 40 mg/day. Upper GI bleed (IV): 80 mg bolus then 8 mg/h infusion or 40 mg IV q12h.',
    adultStandardDose: '20–40 mg once daily (30 min before breakfast)',
    adultMaxDaily: '120 mg q8h in Zollinger-Ellison (routine 40–80 mg/day)',
    adultRenalAdjustment: 'No adjustment required.',
    adultHepaticAdjustment: 'Limit max dose to 10–20 mg/day in severe hepatic impairment.',
    routes: ['Oral', 'Intravenous (IV)'],
    contraindications: [
      'Hypersensitivity to omeprazole or substituted benzimidazoles.',
      'Concomitant rilpivirine or nelfinavir.',
    ],
    warnings: [
      'Long-term use (> 1 year) associated with hypomagnesemia, B12 deficiency, osteoporotic fractures, and C. difficile risk.',
      'Rule out gastric malignancy before prolonged empirical therapy when alarm symptoms exist.',
    ],
    veBrands: ['Omez', 'Omeblock', 'Losec', 'Ulcozol', 'Omeprazol Behrens'],
    veStatus: 'LNME / SPNS Obligatorio',
    veNotes: 'Incluido en LNME y FTN Venezuela en cápsulas 20 mg/40 mg y ampollas IV 40 mg para uso hospitalario SPNS/IVSS.',
  },
  '18631': {
    normalizedName: 'Azithromycin',
    drugType: 'Macrolide Antibiotic (Azalide)',
    atcDescription: 'Macrolides — Antibacterials for systemic use',
    indications: 'Atypical respiratory infections (Mycoplasma, Chlamydophila, Legionella), pertussis, uncomplicated Chlamydia trachomatis genital infections, trachoma, Campylobacter enteritis, and MAC prophylaxis.',
    whoEmlNotes: 'WHO AWaRe Watch group antibiotic: reserve for specific indications such as trachoma, Chlamydia STI, cholera, and atypical pneumonia.',
    pediatricSummary: '10 mg/kg/day once daily for 3 days, OR 10 mg/kg Day 1 followed by 5 mg/kg/day on Days 2–5 (max 500 mg/day).',
    pediatricWeightLabel: '10 mg/kg/day',
    pediatricRenalAdjustment: 'No adjustment for GFR ≥ 10 mL/min; caution if GFR < 10 mL/min.',
    adultSummary: 'Respiratory infections: 500 mg/day for 3 days (or 500 mg Day 1 + 250 mg Days 2–5). Chlamydia urethritis/cervicitis: 1000 mg single oral dose.',
    adultStandardDose: '500 mg once daily x 3 days (or 1 g single dose STI)',
    adultMaxDaily: '2000 mg (single specialized dose)',
    adultRenalAdjustment: 'Caution if GFR < 10 mL/min (AUC increases ~33%).',
    adultHepaticAdjustment: 'Avoid in severe cholestatic liver disease or prior azithromycin-induced jaundice.',
    routes: ['Oral', 'Intravenous (IV)', 'Ophthalmic'],
    contraindications: [
      'Hypersensitivity to azithromycin, erythromycin, or macrolides.',
      'History of cholestatic jaundice/hepatic dysfunction linked to prior azithromycin.',
    ],
    warnings: [
      'QT interval prolongation and Torsades de Pointes risk in hypokalemia, bradycardia, or Class IA/III antiarrhythmics.',
      'May exacerbate myasthenia gravis.',
    ],
    veBrands: ['Zitromax', 'Azitrom', 'Macrozit', 'Saver', 'Azitromicina Elter'],
    veStatus: 'LNME / SPNS Obligatorio',
    veNotes: 'Incluido en LNME Venezuela bajo lineamientos de uso racional de antimicrobianos (Grupo Watch). Verificar registro E.F. en INHRR.',
  },
  '435': {
    normalizedName: 'Albuterol (Salbutamol)',
    drugType: 'Short-Acting Beta-2 Adrenergic Bronchodilator (SABA)',
    atcDescription: 'Selective beta-2-adrenoreceptor agonists, inhalants',
    indications: 'Rapid relief of acute bronchospasm in asthma, COPD exacerbation, bronchodilator-responsive bronchiolitis, and prevention of exercise-induced bronchospasm.',
    whoEmlNotes: 'Core essential rescue bronchodilator for acute asthma attacks and bronchospasm in children and adults.',
    pediatricSummary: 'MDI (100 mcg/puff) via spacer: 2–4 puffs q4–6h (acute flare: 4–8 puffs q20min x 3). Nebulization: 0.15 mg/kg/dose (min 2.5 mg, max 5 mg).',
    pediatricWeightLabel: 'Nebulized: 0.15 mg/kg/dose',
    pediatricRenalAdjustment: 'No specific adjustment required.',
    adultSummary: 'Outpatient rescue: 1–2 inhalations (100–200 mcg) q4–6h PRN. Acute exacerbation: 4–8 puffs q20min up to 4 h, or 2.5–5 mg nebulized.',
    adultStandardDose: '100–200 mcg (1–2 puffs) q4–6h PRN',
    adultMaxDaily: '800 mcg/day outpatient (higher in supervised acute crisis)',
    adultRenalAdjustment: 'No adjustment required.',
    adultHepaticAdjustment: 'No adjustment required.',
    routes: ['Inhalation (MDI / Nebulizer)', 'Intravenous (IV - ICU restricted)'],
    contraindications: [
      'Hypersensitivity to salbutamol/albuterol or HFA propellants.',
      'Uncontrolled severe tachyarrhythmias.',
    ],
    warnings: [
      'Frequent rescue use (> 2 days/week) signals poor asthma control and warrants inhaled corticosteroids (GINA).',
      'High doses may cause transient hypokalemia, tremor, tachycardia, and mild hyperglycemia.',
    ],
    veBrands: ['Salbutan', 'Ventilan', 'Aerolin', 'Salbutamol Valmor'],
    veStatus: 'LNME / SPNS Obligatorio',
    veNotes: 'Esencial en LNME Venezuela (aerosol inhalador 100 mcg y solución para nebulizar 5 mg/mL) en emergencias y consulta neumonológica.',
  },
  '3827': {
    normalizedName: 'Enalapril',
    drugType: 'Antihypertensive — ACE Inhibitor',
    atcDescription: 'ACE inhibitors, plain',
    indications: 'Essential and renovascular hypertension, symptomatic heart failure with reduced ejection fraction (HFrEF), asymptomatic LV dysfunction, and proteinuric diabetic nephropathy.',
    whoEmlNotes: 'Reference WHO essential ACE inhibitor for systemic arterial hypertension and heart failure.',
    pediatricSummary: 'Children ≥ 1 month with hypertension: start 0.08 mg/kg/day (max 5 mg) once daily, titrate up to 0.58 mg/kg/day (max 40 mg/day).',
    pediatricWeightLabel: '0.08–0.58 mg/kg/day',
    pediatricRenalAdjustment: 'Avoid if pediatric eGFR < 30 mL/min/1.73m².',
    adultSummary: 'Hypertension: start 5 mg/day (2.5 mg if on diuretics), maintenance 10–20 mg/day in 1–2 doses (max 40 mg/day). Heart failure: start 2.5 mg/day, target 10–20 mg q12h.',
    adultStandardDose: '10–20 mg/day (in 1 or 2 divided doses)',
    adultMaxDaily: '40 mg/day',
    adultRenalAdjustment: 'GFR 30–80: start 5 mg/day. GFR 10–30: start 2.5 mg/day.',
    adultHepaticAdjustment: 'Conversion to active enalaprilat may be delayed; monitor blood pressure response.',
    routes: ['Oral', 'Intravenous (IV as Enalaprilat)'],
    contraindications: [
      'Pregnancy (2nd/3rd trimester fetal toxicity; discontinue immediately upon pregnancy).',
      'History of ACE-inhibitor-induced, hereditary, or idiopathic angioedema.',
      'Concomitant sacubitril/valsartan (36-hour washout required) or aliskiren in diabetes.',
      'Bilateral renal artery stenosis.',
    ],
    warnings: [
      'Persistent dry cough mediated by bradykinin (5–20%).',
      'Monitor serum creatinine and potassium 1–2 weeks after initiation or dose escalation.',
    ],
    veBrands: ['Enapril', 'Renitec', 'Prilace', 'Enalapril La Santé'],
    veStatus: 'LNME / SPNS Obligatorio',
    veNotes: 'Incluido en LNME Venezuela y programas cardiovasculares del MPPS/IVSS (tabletas 5 mg, 10 mg y 20 mg).',
  },
  '2193': {
    normalizedName: 'Ceftriaxone',
    drugType: '3rd-Generation Cephalosporin Antibiotic',
    atcDescription: 'Third-generation cephalosporins',
    indications: 'Acute bacterial meningitis, community sepsis, severe pneumonia requiring hospitalization, complicated pyelonephritis, intra-abdominal infections (with metronidazole), PID, and gonorrhea.',
    whoEmlNotes: 'WHO essential parenteral cephalosporin (Watch group) for bacterial meningitis, severe sepsis, and complicated infections.',
    pediatricSummary: '50–75 mg/kg/day in 1–2 doses (max 2 g/day). Bacterial meningitis or severe sepsis: 100 mg/kg/day divided q12h or q24h (max 4 g/day).',
    pediatricWeightLabel: '50–100 mg/kg/day',
    pediatricRenalAdjustment: 'No adjustment needed in isolated renal impairment (dual biliary/renal clearance).',
    adultSummary: '1–2 g IV or IM every 24 h depending on severity. Bacterial meningitis: 2 g IV every 12 hours (4 g/day). Uncomplicated gonorrhea: 500 mg IM single dose.',
    adultStandardDose: '1–2 g IV/IM q24h (Meningitis: 2 g IV q12h)',
    adultMaxDaily: '4000 mg/day',
    adultRenalAdjustment: 'No adjustment unless combined severe renal + hepatic failure (max 2 g/day).',
    adultHepaticAdjustment: 'If combined hepatic and renal failure, do not exceed 2 g/day.',
    routes: ['Intravenous (IV)', 'Intramuscular (IM)'],
    contraindications: [
      'Premature neonates up to corrected gestational age of 41 weeks.',
      'Term neonates (≤ 28 days) with hyperbilirubinemia or requiring IV calcium-containing solutions.',
      'Severe hypersensitivity to cephalosporins or anaphylaxis to penicillins.',
    ],
    warnings: [
      'Do not mix or co-administer via the same IV line with calcium-containing solutions (e.g., Ringer Lactate, TPN).',
      'Risk of reversible biliary pseudolithiasis at high pediatric doses.',
    ],
    veBrands: ['Rocephin', 'Ceftriaxona Vitalis', 'Biocef', 'Cefaxona'],
    veStatus: 'LNME / SPNS Obligatorio',
    veNotes: 'Incluido en LNME Venezuela (viales 1 g IV/IM) de uso prioritario intrahospitalario SPNS/IVSS.',
  },
  '28889': {
    normalizedName: 'Loratadine',
    drugType: '2nd-Generation Non-Sedating H1 Antihistamine',
    atcDescription: 'Other antihistamines for systemic use',
    indications: 'Symptomatic relief of seasonal and perennial allergic rhinitis and first-line management of chronic spontaneous urticaria.',
    whoEmlNotes: 'WHO essential non-sedating antihistamine for allergic rhinitis and chronic urticaria.',
    pediatricSummary: 'Ages 2–5 years: 5 mg (5 mL) once daily. Children ≥ 6 years: 10 mg once daily.',
    pediatricWeightLabel: 'Age-band dosing (≥ 2 years)',
    pediatricRenalAdjustment: 'GFR < 30 mL/min: administer standard dose every 48 hours.',
    adultSummary: '10 mg orally once daily without regard to meals.',
    adultStandardDose: '10 mg once daily',
    adultMaxDaily: '10 mg/day',
    adultRenalAdjustment: 'GFR < 30 mL/min: 10 mg every 48 hours.',
    adultHepaticAdjustment: 'Severe hepatic impairment: start with 10 mg every 48 hours.',
    routes: ['Oral'],
    contraindications: [
      'Hypersensitivity to loratadine or desloratadine.',
      'Children under 2 years (standard oral formulations).',
    ],
    warnings: [
      'Discontinue at least 48–72 hours prior to allergy skin prick testing.',
    ],
    veBrands: ['Clarityne', 'Lorex', 'Loratadina Genven', 'Alergit'],
    veStatus: 'LNME / SPNS Obligatorio',
    veNotes: 'Incluido en LNME Venezuela (tabletas 10 mg y jarabe 5 mg/5 mL). Verificar registro E.F. en INHRR.',
  },
  '8640': {
    normalizedName: 'Prednisone',
    drugType: 'Systemic Corticosteroid (Glucocorticoid)',
    atcDescription: 'Glucocorticoids for systemic use',
    indications: 'Acute asthma/COPD exacerbations, autoimmune and systemic inflammatory disorders (SLE, RA, vasculitis), severe allergic reactions, pediatric nephrotic syndrome, and oncology protocols.',
    whoEmlNotes: 'Core WHO essential oral glucocorticoid for asthma flares, croup, autoimmune disease, and oncology regimens.',
    pediatricSummary: 'Asthma flare: 1–2 mg/kg/day (max 40–60 mg/day) for 3–5 days. Initial nephrotic syndrome: 2 mg/kg/day (max 60 mg/day) or 60 mg/m²/day.',
    pediatricWeightLabel: '1–2 mg/kg/day',
    pediatricRenalAdjustment: 'No renal dose adjustment; monitor fluid retention and blood pressure.',
    adultSummary: 'Wide range by indication: 5–60 mg/day preferably in the morning with food to mimic circadian cortisol rhythm.',
    adultStandardDose: 'Asthma flare: 40–50 mg/day x 5 days; Anti-inflammatory: 5–60 mg/day',
    adultMaxDaily: '80–100 mg/day in acute immunologic flares',
    adultRenalAdjustment: 'No adjustment required.',
    adultHepaticAdjustment: 'Requires hepatic conversion to prednisolone; prefer direct prednisolone in severe liver disease.',
    routes: ['Oral'],
    contraindications: [
      'Untreated systemic fungal infections.',
      'Live attenuated vaccines during immunosuppressive dosing.',
      'Known hypersensitivity.',
    ],
    warnings: [
      'Do not abruptly stop after > 10–14 days due to adrenal insufficiency risk.',
      'Risk of hyperglycemia, hypertension, osteoporosis, and infection reactivation.',
    ],
    veBrands: ['Meticorten', 'Prednisona Calox', 'Prednicorten'],
    veStatus: 'LNME / SPNS Obligatorio',
    veNotes: 'Esencial en LNME Venezuela (5 mg, 20 mg, 50 mg) para manejo de crisis asmáticas, reumatología y oncología IVSS.',
  },
  '4603': {
    normalizedName: 'Furosemide',
    drugType: 'Loop Diuretic (High-ceiling)',
    atcDescription: 'High-ceiling diuretics — Sulfonamides, plain',
    indications: 'Edema due to congestive heart failure, hepatic cirrhosis, and renal disease (including nephrotic syndrome), acute pulmonary edema (IV), and resistant hypertension.',
    whoEmlNotes: 'Core WHO essential loop diuretic for volume overload, acute pulmonary edema, and heart failure.',
    pediatricSummary: 'Oral: start 1–2 mg/kg/dose every 12–24 h (max 6 mg/kg/day). IV/IM: 1 mg/kg/dose every 6–12 h based on urine output.',
    pediatricWeightLabel: '1–4 mg/kg/day (max 6 mg/kg/day)',
    pediatricRenalAdjustment: 'In refractory oliguria may require supervised higher doses; stop if anuria occurs.',
    adultSummary: 'Oral: 20–80 mg/day in 1–2 doses. Acute pulmonary edema IV: 20–40 mg slow IV over 1–2 min (repeat or double after 20 min if needed).',
    adultStandardDose: '40 mg/day oral (Acute IV: 20–40 mg)',
    adultMaxDaily: '600 mg/day in severe CKD (routine ≤ 160–240 mg/day)',
    adultRenalAdjustment: 'Higher doses often needed in low GFR; contraindicated in anuria.',
    adultHepaticAdjustment: 'Initiate under inpatient monitoring in cirrhotic ascites to prevent hepatic encephalopathy.',
    routes: ['Oral', 'Intravenous (IV)', 'Intramuscular (IM)'],
    contraindications: [
      'Anuria or drug-induced renal failure.',
      'Severe hypovolemia or dehydration.',
      'Severe uncorrected hypokalemia/hyponatremia; hepatic coma.',
    ],
    warnings: [
      'Ototoxicity risk after rapid IV boluses (> 4 mg/min at high doses) or with aminoglycosides.',
      'Monitor electrolytes (Na+, K+, Mg2+), creatinine, and blood pressure.',
    ],
    veBrands: ['Lasix', 'Furosemida Behrens', 'Seguril', 'Diurix'],
    veStatus: 'LNME / SPNS Obligatorio',
    veNotes: 'Incluido en LNME y FTN Venezuela (tabletas 40 mg y ampollas IV 20 mg/2 mL) en emergencias y cardiología.',
  },
  '83367': {
    normalizedName: 'Atorvastatin',
    drugType: 'Lipid-Lowering Agent — Statin (HMG-CoA Reductase Inhibitor)',
    atcDescription: 'HMG CoA reductase inhibitors',
    indications: 'Primary and secondary prevention of major cardiovascular events (MI, stroke, revascularization), primary hypercholesterolemia, and heterozygous familial hypercholesterolemia (≥ 10 years).',
    whoEmlNotes: 'Complementary WHO EML lipid-lowering agent for secondary cardiovascular prevention and high atherosclerotic risk.',
    pediatricSummary: 'Heterozygous familial hypercholesterolemia (≥ 10 years): start 10 mg once daily, titrate after ≥ 4 weeks up to max 20 mg/day.',
    pediatricWeightLabel: 'Fixed age-based dosing (≥ 10 years)',
    pediatricRenalAdjustment: 'No dose adjustment required.',
    adultSummary: 'Moderate intensity: 10–20 mg/day. High intensity (ACS, established ASCVD): 40–80 mg once daily at any time of day.',
    adultStandardDose: '20–40 mg/day (High intensity: 40–80 mg/day)',
    adultMaxDaily: '80 mg/day',
    adultRenalAdjustment: 'No adjustment required.',
    adultHepaticAdjustment: 'Contraindicated in active liver disease or persistent unexplained transaminases > 3x ULN.',
    routes: ['Oral'],
    contraindications: [
      'Active hepatic disease or persistent transaminases > 3x ULN.',
      'Pregnancy and lactation.',
      'Hypersensitivity to atorvastatin.',
    ],
    warnings: [
      'Monitor for unexplained severe myalgia or proximal weakness (rare myopathy/rhabdomyolysis risk); check CK.',
    ],
    veBrands: ['Lipitor', 'Atorvastatina La Santé', 'Lipostin', 'Tarimyl'],
    veStatus: 'LNME / SPNS Obligatorio',
    veNotes: 'Incluido en LNME Venezuela y programas cardiovasculares en presentaciones de 10 mg, 20 mg y 40 mg.',
  },
  '19711': {
    normalizedName: 'Amoxicillin / Clavulanate',
    drugType: 'Beta-lactam Antibiotic + Beta-lactamase Inhibitor',
    atcDescription: 'Combinations of penicillins, incl. beta-lactamase inhibitors',
    indications: 'Complicated acute bacterial sinusitis, persistent acute otitis media, animal/human bites, skin/soft tissue infections, aspiration pneumonia, and UTI due to beta-lactamase-producing bacteria.',
    whoEmlNotes: 'WHO Access combination when coverage against beta-lactamase-producing organisms (H. influenzae, M. catarrhalis, MSSA, anaerobes) is needed.',
    pediatricSummary: 'Always dose by AMOXICILLIN component: 40–45 mg/kg/day q12h (7:1 ratio) or 80–90 mg/kg/day q12h for resistant AOM/pneumonia (14:1 ratio).',
    pediatricWeightLabel: '40–90 mg/kg/day (amoxicillin component)',
    pediatricRenalAdjustment: 'GFR 10–30 mL/min: 15 mg/kg q12h (4:1 or 7:1). GFR < 10 mL/min: 15 mg/kg q24h.',
    adultSummary: '875/125 mg every 12 h or 500/125 mg every 8 h orally at the start of meals. Inpatient IV: 1000/200 mg q8h.',
    adultStandardDose: '875/125 mg oral q12h or 500/125 mg q8h',
    adultMaxDaily: '1750–2000 mg amoxicillin (oral) / 4000 mg (XR)',
    adultRenalAdjustment: 'GFR < 30 mL/min: DO NOT use 875/125 mg tablets; use 500/125 mg q12h (GFR 10–30) or q24h (GFR < 10).',
    adultHepaticAdjustment: 'Monitor liver enzymes; contraindicated if prior co-amoxiclav cholestatic jaundice.',
    routes: ['Oral', 'Intravenous (IV)'],
    contraindications: [
      'Hypersensitivity to beta-lactams (penicillins or cephalosporins).',
      'History of cholestatic jaundice or hepatic dysfunction caused by amoxicillin/clavulanate.',
    ],
    warnings: [
      'Do not substitute two 250/125 mg tablets for one 500/125 mg tablet (doubles clavulanate dose).',
      'Administer at the start of meals to reduce GI intolerance.',
    ],
    veBrands: ['Augmentin', 'Fulgram', 'Curam', 'Clavulin', 'Amoxicilina/Clavulánico Elter'],
    veStatus: 'LNME / SPNS Obligatorio',
    veNotes: 'Incluido en LNME y FTN Venezuela (875/125 mg tabletas y suspensión pediátrica). Verificar registro sanitario E.F. en INHRR.',
  },
};

export function enrichSeedMedicationsWithVeAndBilingual(
  baseList: MedicationRecord[]
): MedicationRecord[] {
  const nowIso = new Date().toISOString();
  return baseList.map((med) => {
    const ext = EN_AND_VE_MAP[med.rxcui];
    const hasVe = med.countryAdaptations.some((c) => c.countryCode === 'VE');
    const veAdaptation: CountryAdaptation = {
      countryCode: 'VE',
      countryName: 'Venezuela',
      authority: 'MPPS / INHRR / SACS',
      formularyStatus: ext?.veStatus || 'LNME / SPNS Obligatorio',
      localBrandExamples: ext?.veBrands || med.brandNames.slice(0, 3),
      notes:
        ext?.veNotes ||
        'Adecuación normativa Venezuela (LNME / FTN MPPS). Verificar Registro Sanitario E.F. en INHRR.',
      registryUrl: 'https://inhrr.gob.ve/',
    };

    const countryAdaptations = hasVe
      ? med.countryAdaptations
      : [veAdaptation, ...med.countryAdaptations];

    const esFields: LocalizedMedicationFields = {
      normalizedName: med.normalizedName,
      drugType: med.drugType,
      atcDescription: med.atcDescription,
      indications: med.indications,
      whoEmlNotes: med.whoEml.notes,
      pediatricSummary: med.posology.pediatric.summary,
      pediatricWeightLabel: med.posology.pediatric.weightBasedMgKgDay,
      pediatricRenalAdjustment: med.posology.pediatric.renalAdjustment,
      adultSummary: med.posology.adult.summary,
      adultStandardDose: med.posology.adult.standardDose,
      adultMaxDaily: med.posology.adult.maxDaily,
      adultRenalAdjustment: med.posology.adult.renalAdjustment,
      adultHepaticAdjustment: med.posology.adult.hepaticAdjustment,
      routes: med.routes,
      contraindications: med.contraindications,
      warnings: med.warnings,
      interactions: med.interactions,
    };

    const enFields: LocalizedMedicationFields = ext
      ? {
          normalizedName: ext.normalizedName,
          drugType: ext.drugType,
          atcDescription: ext.atcDescription,
          indications: ext.indications,
          whoEmlNotes: ext.whoEmlNotes,
          pediatricSummary: ext.pediatricSummary,
          pediatricWeightLabel: ext.pediatricWeightLabel,
          pediatricRenalAdjustment: ext.pediatricRenalAdjustment,
          adultSummary: ext.adultSummary,
          adultStandardDose: ext.adultStandardDose,
          adultMaxDaily: ext.adultMaxDaily,
          adultRenalAdjustment: ext.adultRenalAdjustment,
          adultHepaticAdjustment: ext.adultHepaticAdjustment,
          routes: ext.routes,
          contraindications: ext.contraindications,
          warnings: ext.warnings,
          interactions: med.interactions,
        }
      : esFields;

    const parsed = deterministicParseInternationalPosology({
      rxcui: med.rxcui,
      normalizedName: med.normalizedName,
      routes: med.routes,
      indicationsRaw: med.indications,
      dosageRaw: med.posology.adult.summary,
      pediatricRaw: med.posology.pediatric.summary,
      contraindicationsRaw: med.contraindications.join('. '),
      warningsRaw: med.warnings.join('. '),
      presentations: med.presentations,
    });

    const pedMin = med.posology.pediatric.minMgKgDay ?? parsed.structuredPosology.numericLimits.pediatricMinMgKgDay;
    const pedMax = med.posology.pediatric.maxMgKgDay ?? parsed.structuredPosology.numericLimits.pediatricMaxMgKgDay;
    const pedDoses = med.posology.pediatric.dosesPerDay ?? parsed.structuredPosology.numericLimits.pediatricDefaultDosesPerDay;
    const pedMaxDaily =
      med.posology.pediatric.maxAbsoluteDailyMg ?? parsed.structuredPosology.numericLimits.pediatricMaxDailyMg;

    const curatedLimits: NumericDosingLimits = {
      ...parsed.structuredPosology.numericLimits,
      pediatricMinMgKgDay: pedMin ?? null,
      pediatricMaxMgKgDay: pedMax ?? null,
      pediatricDefaultDosesPerDay: pedDoses ?? null,
      pediatricMaxDailyMg: pedMaxDaily ?? null,
      extractionMethod: 'curated',
      extractedAt: med.updatedAt || nowIso,
    };

    const curatedRegimens: DosingRegimen[] = [];
    if (pedMin != null || pedMax != null) {
      curatedRegimens.push({
        id: `curated-ped-${med.rxcui}`,
        indicationOrDiagnosis: `Uso pediátrico general (${med.indications.slice(0, 90)})`,
        population: 'pediatric',
        ageMinYears: 0.25,
        ageMaxYears: 17,
        route: med.routes[0] || 'Oral',
        doseBasis: 'mg_per_kg_day',
        minDoseValue: pedMin ?? pedMax ?? null,
        maxDoseValue: pedMax ?? pedMin ?? null,
        doseUnit: 'mg/kg/día',
        intervalHours: pedDoses ? Math.round(24 / pedDoses) : null,
        dosesPerDay: pedDoses ?? null,
        maxDailyDoseMg: pedMaxDaily ?? null,
        maxDailyMgPerKg: pedMax ?? null,
        renalAdjustmentText: med.posology.pediatric.renalAdjustment,
        clinicalNotes: med.posology.pediatric.summary,
        sourceOrigin: 'Curated WHO EML',
      });
    }
    for (const ab of med.posology.pediatric.ageBands) {
      curatedRegimens.push({
        id: `curated-band-${med.rxcui}-${curatedRegimens.length + 1}`,
        indicationOrDiagnosis: `Banda etaria: ${ab.band}`,
        population: ab.band.toLowerCase().includes('neonat') ? 'neonate' : 'pediatric',
        route: med.routes[0] || 'Oral',
        doseBasis: 'other',
        doseUnit: ab.dose,
        maxDailyDoseMg: curatedLimits.pediatricMaxDailyMg ?? curatedLimits.adultMaxDailyMg ?? null,
        clinicalNotes: `${ab.dose} · ${ab.frequency} · Máx: ${ab.maxDaily}`,
        sourceOrigin: 'Curated WHO EML',
      });
    }
    curatedRegimens.push({
      id: `curated-adult-${med.rxcui}`,
      indicationOrDiagnosis: `Esquema estándar adulto (${med.indications.slice(0, 90)})`,
      population: 'adult',
      ageMinYears: 18,
      route: med.routes[0] || 'Oral',
      doseBasis: curatedLimits.adultMinSingleDoseMg ? 'fixed_mg' : 'other',
      minDoseValue: curatedLimits.adultMinSingleDoseMg ?? null,
      maxDoseValue: curatedLimits.adultMaxSingleDoseMg ?? null,
      doseUnit: 'mg',
      maxSingleDoseMg: curatedLimits.adultMaxSingleDoseMg ?? null,
      maxDailyDoseMg: curatedLimits.adultMaxDailyMg ?? null,
      renalAdjustmentText: med.posology.adult.renalAdjustment,
      clinicalNotes: `${med.posology.adult.standardDose}. ${med.posology.adult.summary}`,
      sourceOrigin: 'Curated WHO EML',
    });

    const curatedConcentrations = extractStructuredConcentrationsFromTexts(
      med.presentations.map((p) => ({
        form: p.form,
        route: med.routes[0] || 'Oral',
        text: p.strength,
      })),
      'Curated'
    );

    const curatedStructuredPosology: StructuredPosology = med.structuredPosology || {
      regimens: curatedRegimens,
      concentrations: curatedConcentrations,
      numericLimits: curatedLimits,
      internationalSummaryText: `${med.posology.adult.summary}\n\nPediatría: ${med.posology.pediatric.summary}`,
      nationalInhrrSummaryText: null,
    };

    const curatedWarnings: MedicationWarningRow[] =
      med.warningTable || [
        ...parsed.warningTable,
        ...med.warnings.map((w) => ({
          category: 'Interacción / Administración' as const,
          severity: 'Moderada' as const,
          affectedParameter: 'Advertencia clínica OMS/FDA',
          numericLimit: curatedLimits.adultMaxDailyMg
            ? `Máx adulto ${curatedLimits.adultMaxDailyMg} mg/día`
            : 'Ver ficha',
          warningText: w,
          recommendedAction: 'Evaluar clínica y monitorizar al paciente.',
          sourceOrigin: 'Internacional (FDA/OMS)' as const,
        })),
      ];

    const veSnap = countryAdaptations.find((c) => c.countryCode === 'VE')?.inhrrSnapshot;
    const defaultConcordance =
      med.concordanceReport ||
      (veSnap?.inhrrStructuredAnalysis?.pdfAnalyzed
        ? undefined
        : {
            status: 'parcial_sin_datos' as const,
            noticeBanner:
              'Datos internacionales curados disponibles. Ejecuta "Consultar INHRR en vivo" para descargar y comparar la Ficha PDF oficial de Venezuela.',
            internationalNumericRecovered: true,
            nationalPdfAnalyzed: false,
            nationalNumericRecovered: false,
            nationalPdfUrl: veSnap?.fichas?.[0]?.pdfUrl || med.sources.inhrrFichaPdfUrl || null,
            discrepancies: [],
            checkedAt: med.updatedAt || nowIso,
          });

    return {
      ...med,
      countryAdaptations,
      structuredPosology: curatedStructuredPosology,
      warningTable: curatedWarnings,
      concordanceReport: defaultConcordance,
      translations: med.translations || {
        es: esFields,
        en: enFields,
      },
      sources: {
        ...med.sources,
        inhrrUrl: med.sources.inhrrUrl || 'https://inhrr.gob.ve/sismed/productos-farma',
      },
      createdAt: med.createdAt || nowIso,
      updatedAt: med.updatedAt || nowIso,
    };
  });
}
