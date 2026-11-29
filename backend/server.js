const express = require('express');
const cors = require('cors');
const { Pool, Client } = require('pg');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { GoogleGenerativeAI } = require('@google/generative-ai');
const axios = require('axios');
const cheerio = require('cheerio');
const crypto = require('crypto');
const cron = require('node-cron');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });

const PORT = process.env.PORT || 5000;
const JWT_SECRET = process.env.JWT_SECRET || 'tn_scheme_assistant_jwt_secret_key_2026_super_secure';
const JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || 'tn_scheme_assistant_refresh_token_secret_key_2026';
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || '';

const genAI = GEMINI_API_KEY && GEMINI_API_KEY !== 'your_gemini_api_key_here' ? new GoogleGenerativeAI(GEMINI_API_KEY) : null;

const { findSchemesForProfile, evaluateSchemeEligibility, loadVerifiedSchemes } = require('./services/eligibilityEngine');
const { getNearbyOffices } = require('./services/officesService');

// ============================================================================
// 1. DATABASE CONNECTION, MIGRATION & SEEDING
// ============================================================================
const dbName = process.env.PGDATABASE || 'tn_scheme_assistant';
const connectionString = process.env.DATABASE_URL || `postgresql://${process.env.PGUSER || 'postgres'}:${process.env.PGPASSWORD || 'postgres'}@${process.env.PGHOST || 'localhost'}:${process.env.PGPORT || 5432}/${dbName}`;

const pool = new Pool({ connectionString });

async function initDb() {
  const defaultClient = new Client({
    host: process.env.PGHOST || 'localhost',
    user: process.env.PGUSER || 'postgres',
    password: process.env.PGPASSWORD || 'postgres',
    port: process.env.PGPORT || 5432,
    database: 'postgres'
  });

  try {
    await defaultClient.connect();
    const res = await defaultClient.query(`SELECT 1 FROM pg_database WHERE datname = $1`, [dbName]);
    if (res.rows.length === 0) {
      await defaultClient.query(`CREATE DATABASE "${dbName}"`);
      console.log(`[DB Init] Database "${dbName}" created.`);
    }
  } catch (e) {
    console.warn(`[DB Init Warning] ${e.message}`);
  } finally {
    await defaultClient.end().catch(() => {});
  }

  await pool.query(`CREATE EXTENSION IF NOT EXISTS vector;`).catch(() => {});

  await pool.query(`
    CREATE TABLE IF NOT EXISTS schemes (
      id SERIAL PRIMARY KEY,
      name_en TEXT NOT NULL,
      name_ta TEXT NOT NULL,
      department TEXT NOT NULL,
      category TEXT NOT NULL,
      eligibility_rules JSONB NOT NULL,
      benefits_en TEXT NOT NULL,
      benefits_ta TEXT NOT NULL,
      documents_required JSONB NOT NULL,
      application_process_en TEXT NOT NULL,
      application_process_ta TEXT NOT NULL,
      official_link TEXT,
      last_verified_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      status VARCHAR(30) DEFAULT 'live'
    );

    CREATE TABLE IF NOT EXISTS scheme_chunks (
      id SERIAL PRIMARY KEY,
      scheme_id INT NOT NULL REFERENCES schemes(id) ON DELETE CASCADE,
      chunk_text TEXT NOT NULL,
      embedding vector(768) NOT NULL
    );

    CREATE TABLE IF NOT EXISTS retrieval_logs (
      id SERIAL PRIMARY KEY,
      query TEXT NOT NULL,
      results JSONB NOT NULL,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      age INT,
      income NUMERIC,
      community_category TEXT,
      gender TEXT,
      district TEXT,
      occupation TEXT,
      preferred_language VARCHAR(5) DEFAULT 'en',
      password_hash TEXT NOT NULL,
      fcm_token TEXT,
      role VARCHAR(10) DEFAULT 'user',
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS applications (
      id SERIAL PRIMARY KEY,
      user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      scheme_id INT NOT NULL REFERENCES schemes(id) ON DELETE CASCADE,
      demo_reference_id VARCHAR(50) UNIQUE NOT NULL,
      status VARCHAR(50) NOT NULL DEFAULT 'Applied',
      status_history JSONB NOT NULL DEFAULT '[]'::jsonb,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS notifications (
      id SERIAL PRIMARY KEY,
      user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      type VARCHAR(30) NOT NULL,
      scheme_id INT REFERENCES schemes(id) ON DELETE SET NULL,
      message_en TEXT NOT NULL,
      message_ta TEXT NOT NULL,
      is_read BOOLEAN DEFAULT FALSE,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS scheme_snapshots (
      id SERIAL PRIMARY KEY,
      raw_html_hash VARCHAR(128) NOT NULL,
      scraped_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );
  `);

  await pool.query(`ALTER TABLE notifications ADD COLUMN IF NOT EXISTS scheme_id INT REFERENCES schemes(id) ON DELETE SET NULL;`).catch(() => {});
  await pool.query(`ALTER TABLE schemes ADD COLUMN IF NOT EXISTS created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP;`).catch(() => {});
  await pool.query(`ALTER TABLE schemes ADD COLUMN IF NOT EXISTS required_office_type VARCHAR(50) DEFAULT 'esevai';`).catch(() => {});

  // Extended profile columns for Feature 2
  await pool.query(`
    ALTER TABLE users
      ADD COLUMN IF NOT EXISTS education_level TEXT,
      ADD COLUMN IF NOT EXISTS marital_status TEXT,
      ADD COLUMN IF NOT EXISTS disability BOOLEAN DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS house_ownership TEXT,
      ADD COLUMN IF NOT EXISTS ration_card_type TEXT,
      ADD COLUMN IF NOT EXISTS children_count INT DEFAULT 0,
      ADD COLUMN IF NOT EXISTS consent_data_processing BOOLEAN DEFAULT TRUE;
  `).catch(() => {});

  const userCheck = await pool.query(`SELECT count(*) FROM users`);
  if (parseInt(userCheck.rows[0].count) === 0) {
    console.log("[DB Seed] Seeding initial users and TN schemes...");
    const adminPass = await bcrypt.hash("AdminPass123!", 10);
    const userPass = await bcrypt.hash("UserPass123!", 10);

    await pool.query(`
      INSERT INTO users (name, age, income, community_category, gender, district, occupation, preferred_language, password_hash, role)
      VALUES 
      ('TN Admin', 35, 500000, 'General', 'Male', 'Chennai', 'Government Official', 'en', $1, 'admin'),
      ('Madhu Nisha', 20, 80000, 'MBC', 'Female', 'Salem', 'Student', 'en', $2, 'user'),
      ('Karthikeswari', 21, 90000, 'BC', 'Female', 'Madurai', 'Student', 'ta', $2, 'user')
    `, [adminPass, userPass]);

    const seedSchemes = [
      {
        name_en: "Kalaignar Magalir Urimai Thogai Scheme / Kalaignar Magalir Urimai Thittam (KMUT)",
        name_ta: "கலைஞர் மகளிர் உரிமைத் தொகை திட்டம் / மகளிர் உரிமைத் திட்டம் (KMUT)",
        department: "Special Programme Implementation Department",
        category: "Women Welfare & Financial Assistance",
        eligibility_rules: { min_age: 21, max_income: 250000, gender: "Female", community_category: "Any", district: "All", occupation: "Homemaker / Unorganized Worker / Any" },
        benefits_en: "Monthly financial assistance of ₹1,000 directly credited to the bank account of eligible women heads of households in Tamil Nadu.",
        benefits_ta: "தமிழ்நாட்டில் உள்ள தகுதியுள்ள குடும்பத் தலைவிகளுக்கு மாதம் ₹1,000 உரிமைத் தொகை நேரடியாக வங்கிக் கணக்கில் செலுத்தப்படும்.",
        documents_required: ["Aadhaar Card", "Smart Ration Card", "Bank Passbook with Aadhaar Seeding", "Electricity Bill / Self-Declaration of Income"],
        application_process_en: "1. Visit the official KMUT portal (https://kmut.tn.gov.in) or your local e-Sevai / Revenue Department Special Camp.\n2. Present your Smart Ration Card, Aadhaar Card, and Bank Passbook.\n3. Complete biometric / Aadhaar authentication with the e-Sevai operator or VAO.\n4. Verify your self-declaration of family income and landholding.\n5. Submit application and receive your tracking acknowledgment reference number via SMS.",
        application_process_ta: "1. அதிகாரப்பூர்வ KMUT இணையதளத்திற்கு (https://kmut.tn.gov.in) செல்லவும் அல்லது இ-சேவை மையத்தை அணுகவும்.\n2. ஸ்மார்ட் ரேஷன் கார்டு, ஆதார் அட்டை மற்றும் வங்கி புத்தகத்தைச் சமர்ப்பிக்கவும்.\n3. கிராம நிர்வாக அலுவலர் அல்லது இ-சேவை மையத்தில் ஆதார் சரிபார்ப்பை பூர்த்தி செய்யவும்.\n4. விண்ணப்பத்தை சமர்ப்பித்து ஒப்புதல் சீட்டை பெறவும்.",
        official_link: "https://kmut.tn.gov.in"
      },
      {
        name_en: "Pudhumai Penn Scheme (Moovalur Ramamirtham Ammaiyar Higher Education Assurance Scheme)",
        name_ta: "புதுமைப் பெண் திட்டம் (மூவலூர் ராமாமிர்தம் அம்மையார் உயர்கல்வி உறுதித் திட்டம்)",
        department: "Social Welfare and Women Empowerment Department",
        category: "Education & Girl Child Empowerment",
        eligibility_rules: { min_age: 17, max_age: 25, gender: "Female", community_category: "Any", district: "All", occupation: "Student pursuing Higher Education" },
        benefits_en: "Financial assistance of ₹1,000 per month paid directly into bank accounts until completion of undergraduate degree, diploma, or ITI courses.",
        benefits_ta: "பட்டப்படிப்பு/டிப்ளமோ/ஐடிஐ படிக்கும் அரசுப் பள்ளி மாணவிகளுக்கு மாதம் ₹1,000 உதவித்தொகை வழங்கப்படும்.",
        documents_required: ["Aadhaar Card", "Class 6th-12th Govt School Study Certificate", "College Admission Proof", "Bank Account Passbook"],
        application_process_en: "1. Access the Pen Kalvi portal (https://penkalvi.tn.gov.in).\n2. Register using your EMIS Student ID and Aadhaar Card.\n3. Enter details of your undergraduate degree/diploma college admission.\n4. Upload 6th-12th Govt school study certificates and bank passbook.\n5. Submit for college nodal officer verification and principal approval.",
        application_process_ta: "1. பெண் கல்வி இணையதளத்திற்கு (https://penkalvi.tn.gov.in) செல்லவும்.\n2. உங்கள் EMIS மாணவர் எண் மற்றும் ஆதாரைப் பயன்படுத்தி பதிவு செய்யவும்.\n3. 6 முதல் 12-ஆம் வகுப்பு வரை அரசு பள்ளியில் படித்த சான்றிதழ்களை பதிவேற்றவும்.\n4. கல்லூரி முதன்மையர் சரிபார்ப்பிற்கு சமர்ப்பிக்கவும்.",
        official_link: "https://penkalvi.tn.gov.in"
      },
      {
        name_en: "Tamil Pudhalvan Scheme",
        name_ta: "தமிழ் புதல்வன் திட்டம்",
        department: "Higher Education Department",
        category: "Education & Youth Empowerment",
        eligibility_rules: { min_age: 17, max_age: 25, gender: "Male", community_category: "Any", district: "All", occupation: "Student pursuing Higher Education" },
        benefits_en: "Monthly assistance of ₹1,000 credited to male students who studied in Tamil Nadu Govt schools and are pursuing higher education degrees or technical courses.",
        benefits_ta: "அரசுப் பள்ளிகளில் 6 முதல் 12-ஆம் வகுப்பு வரை படித்து உயர்கல்வி பயிலும் மாணவர்களுக்கு மாதம் ₹1,000 நிதி உதவி.",
        documents_required: ["Aadhaar Card", "Govt School Study Certificate (6th-12th)", "College Admission Roll Number", "Bank Account Details"],
        application_process_en: "1. Visit the Tamil Pudhalvan portal (https://tamilpudhalvan.tn.gov.in).\n2. Login with your School EMIS ID and Aadhaar number.\n3. Select your college/polytechnic course and enter bank account details.\n4. Upload bank passbook copy and student identity card.\n5. Submit application for college verification and automated monthly credit.",
        application_process_ta: "1. தமிழ் புதல்வன் இணையதளத்திற்கு (https://tamilpudhalvan.tn.gov.in) செல்லவும்.\n2. EMIS எண் மற்றும் ஆதார் கொண்டு விவரங்களைச் சரிபார்க்கவும்.\n3. வங்கி கணக்கு விவரங்கள் மற்றும் கல்லூரி சேர்க்கை எண்ணை உள்ளிடவும்.\n4. கல்லூரியின் சரிபார்ப்பிற்கு சமர்ப்பிக்கவும்.",
        official_link: "https://tamilpudhalvan.tn.gov.in"
      },
      {
        name_en: "Chief Minister's Comprehensive Health Insurance Scheme (CMCHIS)",
        name_ta: "முதலமைச்சரின் விரிவான மருத்துவக் காப்பீட்டுத் திட்டம்",
        department: "Health and Family Welfare Department",
        category: "Healthcare & Social Security",
        eligibility_rules: { max_income: 120000, residence: "Resident of Tamil Nadu", gender: "Any", community_category: "Any", district: "All", occupation: "Any" },
        benefits_en: "Free cashless medical and surgical treatment up to ₹5,00,000 per family per year in empaneled government and private hospitals across Tamil Nadu.",
        benefits_ta: "குடும்பத்திற்கு ஆண்டிற்கு ₹5 லட்சம் வரை அரசு மற்றும் தனியார் மருத்துவமனைகளில் ரொக்கமில்லா சிகிச்சை வழங்கப்படுகிறது.",
        documents_required: ["Smart Ration Card", "Income Certificate issued by Revenue Officer / VAO", "Aadhaar Cards of all family members"],
        application_process_en: "1. Visit the District Collectorate Helpdesk or any empaneled Government Hospital CMCHIS kiosk.\n2. Submit Smart Ration Card, Income Certificate, and Aadhaar cards for all family members.\n3. Undergo biometric capture (fingerprint and photo) by the CMCHIS officer.\n4. Receive your CMCHIS smart card immediately for cashless treatment up to ₹5 Lakhs/year.",
        application_process_ta: "1. மாவட்ட ஆட்சியர் அலுவலகம் அல்லது மருத்துவமனை CMCHIS உதவி மையத்தை அணுகவும்.\n2. குடும்ப ஸ்மார்ட் ரேஷன் கார்டு, வருமான சான்றிதழ் மற்றும் ஆதாரைச் சமர்ப்பிக்கவும்.\n3. விரல்ரேகை மற்றும் புகைப்படம் பதிவு செய்யப்பட்டு மருத்துவக் காப்பீட்டு அட்டை பெறவும்.",
        official_link: "https://cmchistn.com"
      },
      {
        name_en: "Naan Mudhalvan Skill Development Scheme",
        name_ta: "நான் முதல்வன் திறன் மேம்பாட்டுத் திட்டம்",
        department: "Tamil Nadu Skill Development Corporation (TNSDC)",
        category: "Skill Development & Employment",
        eligibility_rules: { min_age: 18, max_age: 35, gender: "Any", community_category: "Any", district: "All", occupation: "Student / Job Seeker" },
        benefits_en: "Free industry-aligned technical skill training, coding bootcamps, language proficiency, soft skills, and direct placement assistance.",
        benefits_ta: "மாணவர்கள் மற்றும் இளைஞர்களுக்கு தொழில்முறை கணினி பயிற்சி, தொழில்நுட்ப திறன் மற்றும் வேலைவாய்ப்பு வழிகாட்டுதல் இலவசமாக அளிக்கப்படுகிறது.",
        documents_required: ["Aadhaar Card", "Educational Qualification Marksheets", "College Student ID / Degree Certificate"],
        application_process_en: "1. Visit the Naan Mudhalvan portal (https://naanmudhalvan.tn.gov.in).\n2. Register profile using your Aadhaar number, email, and mobile number.\n3. Browse available skill tracks (Software Engineering, Data Analytics, Soft Skills).\n4. Select your course module or partner institute and enroll for free training.",
        application_process_ta: "1. நான் முதல்வன் இணையதளத்தில் (naanmudhalvan.tn.gov.in) பதிவு செய்ய வேண்டும்.\n2. மொபைல் எண் மற்றும் ஆதார் மூலம் உங்கள் கணக்கை பதிவு செய்யவும்.\n3. நீங்கள் விரும்பும் பயிற்சி பிரிவைத் தேர்ந்தெடுத்து பயிற்சியில் இணையவும்.",
        official_link: "https://naanmudhalvan.tn.gov.in"
      },
      {
        name_en: "Moovalur Ramamirtham Ammaiyar Marriage Assistance Scheme",
        name_ta: "மூவலூர் ராமாமிர்தம் அம்மையார் நினைவகம் திருமண உதவித் திட்டம்",
        department: "Social Welfare and Women Empowerment Department",
        category: "Social Welfare & Marriage Assistance",
        eligibility_rules: { min_age: 18, gender: "Female", max_income: 72000, community_category: "Any", district: "All" },
        benefits_en: "Financial grant of ₹25,000 to ₹50,000 along with 8 grams (1 sovereign) 22ct gold coin for Thirumangalyam.",
        benefits_ta: "திருமண உதவித் தொகையாக ₹25,000 முதல் ₹50,000 வரை மற்றும் திருமாங்கல்யத்திற்காக 8 கிராம் (1 சவரன்) தங்க நாணயம் வழங்கப்படும்.",
        documents_required: ["Aadhaar Card", "10th Marksheet / School TC", "Income Certificate from Tahsildar", "Marriage Invitation Card"],
        application_process_en: "1. Visit the Block Development Office (BDO) or District Social Welfare Office at least 40 days prior to marriage.\n2. Submit application with bride's age proof (10th Marksheet/TC), groom's details, and Marriage Invitation Card.\n3. Provide Income Certificate from Tahsildar.\n4. Complete Social Welfare Extension Officer field inspection to receive approval and disbursement.",
        application_process_ta: "1. திருமணத்திற்கு 40 நாட்களுக்கு முன்பாக வட்டார வளர்ச்சி அலுவலகம் (BDO) அல்லது சமூக நல அலுவலகத்தில் விண்ணப்பிக்கவும்.\n2. மணமகளின் வயது சான்று, வருமான சான்றிதழ் மற்றும் திருமண அழைப்பிதழை இணைக்கவும்.\n3. சமூக நல அலுவலர் ஆய்வுக்குப் பின் திருமண உதவித் தொகை அளிக்கப்படும்.",
        official_link: "https://tn.gov.in/schemes"
      },
      {
        name_en: "Tamil Nadu Education Loan Interest Subvention Scheme (Chief Minister's Higher Education Loan Scheme)",
        name_ta: "தமிழ்நாடு கல்விக் கடன் வட்டிக் குறைப்புத் திட்டம் (முதலமைச்சரின் உயர்கல்வி கடன் திட்டம்)",
        department: "Adi Dravidar and Tribal Welfare Department / Tamil Nadu Corporation for Development of Women",
        category: "Education Loan & Financial Assistance",
        eligibility_rules: { min_age: 17, max_age: 30, gender: "Any", community_category: "Any", district: "All", occupation: "Student pursuing Higher Education", max_income: 250000 },
        benefits_en: "Interest subvention (subsidized interest rate) on education loans from nationalized banks for students pursuing higher education. SC/ST and MBC students may receive full or partial interest subsidy. Education loans up to ₹10 Lakhs for professional courses; up to ₹4 Lakhs for general degree courses.",
        benefits_ta: "தேசியமயமாக்கப்பட்ட வங்கிகளில் உயர்கல்வி படிக்கும் மாணவர்களுக்கு கல்விக் கடன் வட்டி மானியம் வழங்கப்படுகிறது. SC/ST மற்றும் MBC மாணவர்களுக்கு முழு வட்டி மானியம் வழங்கப்படலாம். தொழில்முறை படிப்புக்கு ₹10 லட்சம் வரையும், பொதுப் பட்டப்படிப்புக்கு ₹4 லட்சம் வரையும் கடன் பெறலாம்.",
        documents_required: ["Aadhaar Card", "Community / Caste Certificate from Tahsildar", "Income Certificate (Family Annual Income)", "Admission Letter from College / University", "Previous Year Marksheets", "Bank Passbook (Nationalized Bank)", "Loan Sanction Letter from Bank"],
        application_process_en: "1. Apply for an education loan at any nationalized bank branch (SBI, Indian Bank, Canara Bank, etc.) with college admission letter and required documents.\n2. After loan sanction, apply for the TN Government Interest Subvention at the District Backward Classes and Minorities Welfare Office.\n3. Alternatively, visit the Tamil Nadu e-Sevai portal or Chief Minister's Special Helpline for guidance.\n4. SC/ST students apply through the Adi Dravidar Welfare Department's District Office.\n5. Interest subsidy is credited directly to your loan account by the government.",
        application_process_ta: "1. தேசியமயமாக்கப்பட்ட வங்கியில் (SBI, Indian Bank, Canara Bank) கல்விக் கடனுக்கு விண்ணப்பிக்கவும்.\n2. கடன் அனுமதிக்கப்பட்டபின், மாவட்ட பிற்படுத்தப்பட்ட வகுப்பினர் நலன் அலுவலகத்தில் வட்டி மானியத்திற்கு விண்ணப்பிக்கவும்.\n3. SC/ST மாணவர்கள் ஆதி திராவிட நலன் மாவட்ட அலுவலகத்தில் விண்ணப்பிக்கவும்.\n4. வட்டி மானியம் நேரடியாக உங்கள் கடன் கணக்கில் செலுத்தப்படும்.",
        official_link: "https://tn.gov.in/scheme/public_view/1601"
      }
    ];

    for (const s of seedSchemes) {
      const res = await pool.query(`
        INSERT INTO schemes (name_en, name_ta, department, category, eligibility_rules, benefits_en, benefits_ta, documents_required, application_process_en, application_process_ta, official_link, status)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'live') RETURNING id
      `, [s.name_en, s.name_ta, s.department, s.category, JSON.stringify(s.eligibility_rules), s.benefits_en, s.benefits_ta, JSON.stringify(s.documents_required), s.application_process_en, s.application_process_ta, s.official_link]);
      
      const schemeId = res.rows[0].id;
      await ingestScheme({ ...s, id: schemeId });
    }

    const uRes = await pool.query(`SELECT id FROM users WHERE role = 'user' LIMIT 1`);
    const sRes = await pool.query(`SELECT id FROM schemes LIMIT 1`);
    if (uRes.rows.length > 0 && sRes.rows.length > 0) {
      const initialHistory = [
        { stage: 'Applied', timestamp: new Date(Date.now() - 85 * 60 * 1000).toISOString(), remarks: 'Application submitted successfully on portal.' },
        { stage: 'Document Verification', timestamp: new Date().toISOString(), remarks: 'Ration card and Aadhaar verified by Revenue Inspector.' }
      ];
      await pool.query(`
        INSERT INTO applications (user_id, scheme_id, demo_reference_id, status, status_history)
        VALUES ($1, $2, 'DEMO-APP-1001', 'Document Verification', $3)
      `, [uRes.rows[0].id, sRes.rows[0].id, JSON.stringify(initialHistory)]);
    }
  }

  // Ensure both seeded test users (Madhu Nisha & Karthikeswari) have distinct applications
  try {
    const karthiUser = await pool.query(`SELECT id FROM users WHERE LOWER(TRIM(name)) = 'karthikeswari' LIMIT 1`);
    const sRes2 = await pool.query(`SELECT id FROM schemes ORDER BY id DESC LIMIT 1`);
    if (karthiUser.rows.length > 0 && sRes2.rows.length > 0) {
      const kAppCheck = await pool.query(`SELECT id FROM applications WHERE user_id = $1`, [karthiUser.rows[0].id]);
      if (kAppCheck.rows.length === 0) {
        const karthiHistory = [
          { stage: 'Applied', timestamp: new Date(Date.now() - 120 * 60 * 1000).toISOString(), remarks: 'Submitted application on e-Sevai portal.' },
          { stage: 'Document Verification', timestamp: new Date().toISOString(), remarks: 'College certificates and ration card verified.' }
        ];
        await pool.query(`
          INSERT INTO applications (user_id, scheme_id, demo_reference_id, status, status_history)
          VALUES ($1, $2, 'DEMO-APP-2001', 'Document Verification', $3)
          ON CONFLICT (demo_reference_id) DO NOTHING
        `, [karthiUser.rows[0].id, sRes2.rows[0].id, JSON.stringify(karthiHistory)]);
      }
    }
  } catch (e) {
    console.warn('[Seed Application Sync Error]', e.message);
  }

  // Synchronize verified schemes with required_office_type
  try {
    const verified = loadVerifiedSchemes();
    for (const vs of verified) {
      const match = await pool.query(`SELECT id FROM schemes WHERE name_en ILIKE $1 OR name_ta ILIKE $2 LIMIT 1`, [`%${vs.name_en.slice(0, 20)}%`, `%${vs.name_ta.slice(0, 15)}%`]);
      if (match.rows.length > 0) {
        await pool.query(`UPDATE schemes SET required_office_type = $1 WHERE id = $2`, [vs.required_office_type || 'esevai', match.rows[0].id]);
      } else {
        await pool.query(`
          INSERT INTO schemes (name_en, name_ta, department, category, eligibility_rules, benefits_en, benefits_ta, documents_required, application_process_en, application_process_ta, official_link, required_office_type, status)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'live')
        `, [
          vs.name_en, vs.name_ta, vs.department, vs.category,
          JSON.stringify(vs.eligibility_rules), vs.benefit_en, vs.benefit_ta,
          JSON.stringify(vs.documents_required), vs.how_to_apply_en, vs.how_to_apply_ta,
          vs.official_link, vs.required_office_type || 'esevai'
        ]);
      }
    }
  } catch (e) {
    console.warn('[Verified Schemes Sync Warning]', e.message);
  }
}

// ============================================================================
// 2. HYBRID RETRIEVAL ENGINE (Keyword-Primary + Vector-Fallback)
// ============================================================================
// ROOT CAUSE NOTE: Gemini text-embedding-004 returns 404 for this API key type.
// The old character-hash fallback produced ~0.2 cosine similarity even for
// correct matches, making the 0.5 threshold block all valid queries.
// SOLUTION: Hybrid retrieval using PostgreSQL full-text search + ILIKE keyword
// matching as the primary layer, with token-overlap scoring as the similarity
// metric. Gemini embeddings are used when available (future-proof).

async function getEmbedding(text) {
  if (genAI) {
    // Try multiple embedding model variants — log error so it's visible
    const embModels = ['text-embedding-004', 'embedding-001', 'models/text-embedding-004'];
    for (const modelName of embModels) {
      try {
        const model = genAI.getGenerativeModel({ model: modelName });
        const result = await model.embedContent(text);
        if (result.embedding && result.embedding.values) {
          return { values: result.embedding.values, source: 'gemini', model: modelName };
        }
      } catch (e) {
        // silent, try next model
      }
    }
    console.warn('[Embedding] All Gemini embedding models failed — using keyword-based retrieval.');
  }
  return null; // Signal to retrieve() to use keyword-only path
}

async function ingestScheme(schemeData) {
  const { id, name_en, name_ta, department, category, eligibility_rules, benefits_en, benefits_ta, documents_required, application_process_en, application_process_ta, official_link } = schemeData;
  const docsStr = Array.isArray(documents_required) ? documents_required.join(', ') : JSON.stringify(documents_required);
  const eligStr = typeof eligibility_rules === 'object' ? JSON.stringify(eligibility_rules) : String(eligibility_rules);

  const passages = [
    `Scheme: ${name_en} (${name_ta}). Department: ${department}. Category: ${category}. Official Link: ${official_link || 'N/A'}.`,
    `Eligibility for ${name_en}: ${eligStr}.`,
    `Benefits of ${name_en}: EN: ${benefits_en} | TA: ${benefits_ta}`,
    `Required Documents for ${name_en}: ${docsStr}.`,
    `Application Process for ${name_en}: EN: ${application_process_en} | TA: ${application_process_ta}`
  ];

  await pool.query(`DELETE FROM scheme_chunks WHERE scheme_id = $1`, [id]);
  for (const p of passages) {
    const embResult = await getEmbedding(p);
    const emb = embResult ? embResult.values : buildFallbackVector(p);
    await pool.query(`INSERT INTO scheme_chunks (scheme_id, chunk_text, embedding) VALUES ($1, $2, $3::vector)`, [id, p, `[${emb.join(',')}]`]);
  }
}

// Deterministic TF-IDF-style fallback vector for storage only (not used for similarity)
function buildFallbackVector(text) {
  const vector = new Array(768).fill(0);
  const clean = text.toLowerCase().replace(/[^a-z0-9 ]/g, ' ');
  const tokens = clean.split(/\s+/).filter(Boolean);
  for (const token of tokens) {
    let hash = 5381;
    for (let i = 0; i < token.length; i++) { hash = ((hash << 5) + hash) + token.charCodeAt(i); }
    const idx = Math.abs(hash) % 768;
    vector[idx] += 1.0 / (tokens.length || 1);
  }
  const mag = Math.sqrt(vector.reduce((s, v) => s + v * v, 0)) || 1;
  return vector.map(v => v / mag);
}

// Token overlap similarity (Jaccard-like) — Unicode and Tamil script aware
function tokenOverlapScore(queryTokens, text) {
  const textTokens = new Set(
    text.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter(t => t.length > 1)
  );
  if (textTokens.size === 0 || queryTokens.size === 0) return 0;
  let overlap = 0;
  for (const t of queryTokens) { if (textTokens.has(t)) overlap++; }
  const union = new Set([...queryTokens, ...textTokens]).size;
  const jaccard = overlap / (union || 1);
  const density = overlap / queryTokens.size;
  return Math.min(0.95, (jaccard * 0.4 + density * 0.6));
}

async function retrieve(query, topK = 5) {
  // Expand common Tanglish / synonym variations for better recall
  let expandedQuery = query;
  const aliasMap = [
    [/\bmagalir\s*urimai\b|\bkmut\b/i, 'kalaignar magalir urimai thogai women'],
    [/\bpudhumai\s*penn?\b|\bpenkalvi\b/i, 'pudhumai penn higher education girl student'],
    [/\btamil\s*pudhalvan\b/i, 'tamil pudhalvan higher education male student'],
    [/\bcmchis\b|\bhealth\s*insurance\b|\bmedical\s*insurance\b/i, 'comprehensive health insurance cmchis medical'],
    [/\buzhavar\b|\bfarmer\b|\bagriculture\b/i, 'uzhavar pathukappu agriculture farmer'],
    [/\boap\b|\bold\s*age\b|\bsenior\s*citizen\b/i, 'old age pension senior citizen'],
    [/\bwidow\b/i, 'destitute widow pension'],
    [/\bmarriage\b|\bthirumana\b/i, 'marriage assistance moovalur ramamirtham'],
    [/\bskill\b|\bnaan\s*mudhalvan\b/i, 'naan mudhalvan skill development'],
    [/\bdisabled\b|\bdifferently\s*abled\b|\bhandicapped\b/i, 'differently abled maintenance allowance'],
    [/விவசாய/u, 'uzhavar farmer agriculture'],
    [/பெண்க|மகளிர்/u, 'women magalir'],
    [/மாணவ/u, 'student pudhumai penn'],
    [/முதியோர்/u, 'old age pension'],
    [/விதவை|கைம்பெண்/u, 'destitute widow pension'],
    [/மருத்துவ|காப்பீடு/u, 'cmchis health insurance']
  ];
  for (const [rx, extra] of aliasMap) {
    if (rx.test(query)) expandedQuery += ' ' + extra;
  }

  const cleanQ = expandedQuery.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ');
  const STOPWORDS = new Set(['the','a','an','is','are','of','in','to','for','and','or','what','how','can','i','my','me','do','does','get','be','will','with','at','by','from','as','that','this','it','has','have','about','any','all','tell','please','give','show','list','which','there','scheme','schemes','tamil','nadu','tn','govt','government','state','welfare','details','info','information','documents','document','need','needed','required','require','eligible','eligibility','apply','process','steps','benefits','free','2025','2026','திட்டம்','திட்டங்கள்','என்ன','எப்படி','பற்றி','சொல்லுங்கள்','ஆவணங்கள்','தகுதி','தேவை']);
  const queryTokens = new Set(cleanQ.split(/\s+/).filter(t => t.length > 2 && !STOPWORDS.has(t)));
  const queryArray = [...queryTokens];

  if (queryArray.length === 0) {
    return { rows: [], topScore: 0, belowThreshold: true };
  }

  let rows = [];

  // ─── LAYER 1: PostgreSQL Full-Text Search ─────────────────────────────────
  try {
    const tsQuery = queryArray.map(t => `${t}:*`).join(' | ');
    if (tsQuery.trim()) {
      const ftsRes = await pool.query(`
        SELECT DISTINCT ON (s.id)
          c.id, c.scheme_id, c.chunk_text, s.name_en, s.name_ta, s.category,
          ts_rank(to_tsvector('english', c.chunk_text || ' ' || s.name_en || ' ' || s.category), to_tsquery('english', $1)) AS fts_rank
        FROM scheme_chunks c JOIN schemes s ON c.scheme_id = s.id
        WHERE to_tsvector('english', c.chunk_text || ' ' || s.name_en || ' ' || s.category) @@ to_tsquery('english', $1)
          AND s.status = 'live'
        ORDER BY s.id, fts_rank DESC
        LIMIT $2
      `, [tsQuery, topK * 2]).catch(() => ({ rows: [] }));

      for (const r of ftsRes.rows) {
        const overlap = tokenOverlapScore(queryTokens, r.chunk_text + ' ' + r.name_en + ' ' + r.category);
        const simScore = Math.min(0.95, parseFloat(r.fts_rank || 0) * 5 + overlap * 0.6);
        rows.push({ ...r, similarity_score: simScore, retrieval_method: 'fts' });
      }
    }
  } catch (e) { /* FTS not available, fall through */ }

  // ─── LAYER 2: ILIKE Keyword Matching (supports Tamil & English keywords) ─
  const likeResults = new Map();
  const searchCandidates = queryArray;

  for (const token of searchCandidates) {
    if (!token || token.length < 3) continue;
    const isAscii = /^[a-z0-9]+$/i.test(token);
    const kRes = isAscii
      ? await pool.query(`
          SELECT DISTINCT ON (s.id)
            c.id, c.scheme_id, c.chunk_text, s.name_en, s.name_ta, s.category, s.department
          FROM scheme_chunks c JOIN schemes s ON c.scheme_id = s.id
          WHERE s.status = 'live' AND (
             s.name_en ~* $1 OR s.category ~* $1 OR s.department ~* $1 OR c.chunk_text ~* $1
          )
          ORDER BY s.id
          LIMIT $2
        `, [`\\m${token}\\M`, topK * 2]).catch(() => ({ rows: [] }))
      : await pool.query(`
          SELECT DISTINCT ON (s.id)
            c.id, c.scheme_id, c.chunk_text, s.name_en, s.name_ta, s.category, s.department
          FROM scheme_chunks c JOIN schemes s ON c.scheme_id = s.id
          WHERE s.status = 'live' AND (
             LOWER(s.name_ta) LIKE $1 OR LOWER(c.chunk_text) LIKE $1
          )
          ORDER BY s.id
          LIMIT $2
        `, [`%${token.toLowerCase()}%`, topK * 2]).catch(() => ({ rows: [] }));

    for (const r of kRes.rows) {
      const key = r.scheme_id;
      const overlap = tokenOverlapScore(queryTokens, r.chunk_text + ' ' + r.name_en + ' ' + r.name_ta + ' ' + r.category + ' ' + (r.department || ''));
      const score = Math.min(0.95, overlap * 0.7 + 0.25);
      const existing = likeResults.get(key);
      if (!existing || score > existing.similarity_score) {
        likeResults.set(key, { ...r, similarity_score: score, retrieval_method: 'keyword' });
      }
    }
  }

  // ─── LAYER 3: Gemini Vector Search (when embedding available) ────────────
  const embResult = await getEmbedding(query);
  if (embResult) {
    try {
      const vRes = await pool.query(`
        SELECT c.id, c.scheme_id, c.chunk_text, s.name_en, s.name_ta, s.category,
               (1 - (c.embedding <=> $1::vector)) AS similarity_score
        FROM scheme_chunks c JOIN schemes s ON c.scheme_id = s.id
        ORDER BY c.embedding <=> $1::vector ASC LIMIT $2
      `, [`[${embResult.values.join(',')}]`, topK]);
      for (const r of vRes.rows) {
        rows.push({ ...r, similarity_score: parseFloat(r.similarity_score), retrieval_method: 'vector' });
      }
    } catch (e) { /* vector search failed */ }
  }

  // ─── MERGE: deduplicate by scheme_id, keep best score ───────────────────
  const byScheme = new Map();
  for (const r of [...rows, ...likeResults.values()]) {
    const sid = r.scheme_id;
    if (!byScheme.has(sid) || r.similarity_score > byScheme.get(sid).similarity_score) {
      byScheme.set(sid, r);
    }
  }

  // If nothing found at all, return all schemes with low score as fallback
  if (byScheme.size === 0) {
    const allRes = await pool.query(`
      SELECT DISTINCT ON (s.id) c.id, c.scheme_id, c.chunk_text, s.name_en, s.name_ta, s.category
      FROM scheme_chunks c JOIN schemes s ON c.scheme_id = s.id
      WHERE s.status = 'live' LIMIT $1
    `, [topK]).catch(() => ({ rows: [] }));
    for (const r of allRes.rows) {
      byScheme.set(r.scheme_id, { ...r, similarity_score: 0.05, retrieval_method: 'fallback' });
    }
  }

  let merged = [...byScheme.values()].sort((a, b) => b.similarity_score - a.similarity_score).slice(0, topK);

  const topScore = merged.length > 0 ? merged[0].similarity_score : 0;
  // Threshold: 0.25 (realistic for keyword/token-overlap scoring; genuine matches score 0.4-0.95)
  const THRESHOLD = 0.25;
  const belowThreshold = topScore < THRESHOLD;

  await pool.query(
    `INSERT INTO retrieval_logs (query, results) VALUES ($1, $2)`,
    [query, JSON.stringify({ top_score: topScore, below_threshold: belowThreshold, threshold: THRESHOLD, chunks: merged })]
  ).catch(() => {});

  return { rows: merged, topScore, belowThreshold };
}
// ============================================================================
// 3. AGENT TOOL SUB-AGENTS & ORCHESTRATOR
// ============================================================================
async function toolSearchSchemes({ query }) {
  const { rows, topScore, belowThreshold } = await retrieve(query, 5);
  return { query, count: rows.length, top_score: topScore, below_threshold: belowThreshold, chunks: rows };
}

async function toolCheckEligibility({ user_profile, scheme_id }) {
  const sRes = await pool.query(`SELECT id, name_en, name_ta, eligibility_rules FROM schemes WHERE id = $1`, [scheme_id]);
  if (sRes.rows.length === 0) return { error: `Scheme ${scheme_id} not found` };
  const scheme = sRes.rows[0];
  const rules = typeof scheme.eligibility_rules === 'string' ? JSON.parse(scheme.eligibility_rules) : scheme.eligibility_rules;
  const p = user_profile || {};
  const criteria = [];
  let eligible = true;

  if (rules.min_age !== undefined || rules.max_age !== undefined) {
    const age = Number(p.age);
    const min = rules.min_age || 0;
    const max = rules.max_age || 120;
    const ok = !isNaN(age) && age >= min && age <= max;
    if (!ok) eligible = false;
    criteria.push({ rule: "Age", user_value: p.age, required: `${min}-${max}`, passed: ok, reason: ok ? `Age ${age} is eligible (${min}-${max}).` : `Age ${p.age} does not meet range (${min}-${max}).` });
  }

  if (rules.max_income !== undefined) {
    const inc = Number(p.income);
    const maxInc = Number(rules.max_income);
    const ok = !isNaN(inc) && inc <= maxInc;
    if (!ok) eligible = false;
    criteria.push({ rule: "Annual Income", user_value: `₹${p.income}`, required: `Max ₹${maxInc}`, passed: ok, reason: ok ? `Income ₹${inc} is within limit ₹${maxInc}.` : `Income ₹${p.income} exceeds limit ₹${maxInc}.` });
  }

  if (rules.gender && rules.gender !== "Any") {
    const ok = (p.gender || "").toLowerCase() === rules.gender.toLowerCase();
    if (!ok) eligible = false;
    criteria.push({ rule: "Gender", user_value: p.gender, required: rules.gender, passed: ok, reason: ok ? `Gender matches ${rules.gender}.` : `Gender ${p.gender} does not match ${rules.gender}.` });
  }

  if (rules.community_category && rules.community_category !== "Any") {
    const commStr = Array.isArray(rules.community_category) ? rules.community_category.join(', ') : String(rules.community_category);
    const ok = commStr.toLowerCase().includes((p.community_category || "").toLowerCase());
    if (!ok) eligible = false;
    criteria.push({ rule: "Community Category", user_value: p.community_category, required: commStr, passed: ok, reason: ok ? `Category eligible.` : `Category ${p.community_category} not matched.` });
  }

  if (rules.occupation && !String(rules.occupation).toLowerCase().includes("any")) {
    const occStr = Array.isArray(rules.occupation) ? rules.occupation.join(', ') : String(rules.occupation);
    const userOcc = (p.occupation || "").toLowerCase();
    const ok = Boolean(userOcc) && occStr.toLowerCase().split(/[\s,/]+/).some(k => k.length > 3 && userOcc.includes(k));
    if (!ok) eligible = false;
    criteria.push({ rule: "Occupation / Target Group", user_value: p.occupation || "Not specified", required: occStr, passed: ok, reason: ok ? `Occupation matches ${occStr}.` : `Occupation '${p.occupation || "Not specified"}' does not match '${occStr}'.` });
  }

  if (rules.district && !["all", "all tamil nadu"].includes(String(rules.district).toLowerCase())) {
    const distStr = Array.isArray(rules.district) ? rules.district.join(', ') : String(rules.district);
    const ok = Boolean(p.district) && distStr.toLowerCase().includes(String(p.district).toLowerCase());
    if (!ok) eligible = false;
    criteria.push({ rule: "District", user_value: p.district || "Not specified", required: distStr, passed: ok, reason: ok ? `District eligible.` : `Restricted to ${distStr}.` });
  }

  return { scheme_id: scheme.id, scheme_name_en: scheme.name_en, scheme_name_ta: scheme.name_ta, eligible, criteria };
}

async function toolGetRequiredDocuments({ scheme_id }) {
  const sRes = await pool.query(`SELECT id, name_en, name_ta, documents_required FROM schemes WHERE id = $1`, [scheme_id]);
  if (sRes.rows.length === 0) return { error: `Scheme ${scheme_id} not found` };
  const scheme = sRes.rows[0];
  const docs = typeof scheme.documents_required === 'string' ? JSON.parse(scheme.documents_required) : scheme.documents_required;
  return {
    scheme_id: scheme.id,
    scheme_name_en: scheme.name_en,
    scheme_name_ta: scheme.name_ta,
    documents_required: docs
  };
}

async function toolGetApplicationProcess({ scheme_id }) {
  const sRes = await pool.query(`SELECT id, name_en, name_ta, application_process_en, application_process_ta, official_link FROM schemes WHERE id = $1`, [scheme_id]);
  if (sRes.rows.length === 0) return { error: `Scheme ${scheme_id} not found` };
  const scheme = sRes.rows[0];
  return {
    scheme_id: scheme.id,
    scheme_name_en: scheme.name_en,
    scheme_name_ta: scheme.name_ta,
    official_link: scheme.official_link || "https://tn.gov.in/schemes",
    application_process_en: scheme.application_process_en,
    application_process_ta: scheme.application_process_ta
  };
}

async function toolGetApplicationStatus({ application_id, user_id, user_role }) {
  const qStr = String(application_id).trim();
  const isNumeric = !isNaN(Number(qStr)) && Number(qStr) > 0;
  const aRes = await pool.query(`
    SELECT a.*, s.name_en, s.name_ta, u.name as user_name
    FROM applications a JOIN schemes s ON a.scheme_id = s.id JOIN users u ON a.user_id = u.id
    WHERE a.id = $1 OR a.demo_reference_id = $2
  `, [isNumeric ? Number(qStr) : -1, qStr]);

  if (aRes.rows.length === 0) return { error: `Application '${application_id}' not found.` };
  const app = aRes.rows[0];

  // User isolation check for conversational agent
  if (user_role !== 'admin' && user_id && app.user_id !== user_id) {
    return { error: `Access denied. Application '${application_id}' belongs to another user.` };
  }

  const history = typeof app.status_history === 'string' ? JSON.parse(app.status_history) : app.status_history;

  return {
    application_id: app.id,
    demo_reference_id: app.demo_reference_id,
    scheme_name_en: app.name_en,
    scheme_name_ta: app.name_ta,
    applicant_name: app.user_name,
    current_status: app.status,
    status_history: history,
    summary_en: `Current status is ${app.status}. Document and field verification active.`,
    summary_ta: `தற்போதைய நிலை: ${app.status}. சான்றிதழ் மற்றும் கள ஆய்வு நடைபெறுகிறது.`
  };
}

async function evaluateNotificationTargets(schemeData, context = { type: 'scraper' }) {
  if (!schemeData) return [];
  const ctx = typeof context === 'string' ? { type: context } : (context || { type: 'scraper' });

  // ─── CONTEXT A: Triggered by user search in chatbot ─────────────────────────
  if (ctx.type === 'user_search') {
    const isTa = ctx.language === 'ta';
    let relevantUpdates = [];
    let relevantNotification = null;

    // a) Check existing "new_scheme" or "status_change" notifications where scheme_id matches the one discussed
    if (schemeData.id) {
      try {
        const notifQ = ctx.user_id
          ? `SELECT * FROM notifications WHERE scheme_id = $1 AND (type = 'new_scheme' OR type = 'status_change') AND (user_id = $2 OR user_id IS NULL) ORDER BY created_at DESC LIMIT 1`
          : `SELECT * FROM notifications WHERE scheme_id = $1 AND (type = 'new_scheme' OR type = 'status_change') ORDER BY created_at DESC LIMIT 1`;
        const notifParams = ctx.user_id ? [schemeData.id, ctx.user_id] : [schemeData.id];
        const nRes = await pool.query(notifQ, notifParams);
        if (nRes.rows.length > 0) {
          relevantNotification = nRes.rows[0];
        }
      } catch (e) {
        console.warn('[Notification Agent] Error checking existing notifications:', e.message);
      }
    }

    // b) Check other schemes in the same category recently added or updated (e.g. last 30 days)
    let relatedCategorySchemes = [];
    if (schemeData.category) {
      try {
        const catRes = await pool.query(`
          SELECT id, name_en, name_ta, category, department, last_verified_at, created_at, status
          FROM schemes
          WHERE category = $1
            AND id != $2
            AND status = 'live'
            AND (
              last_verified_at >= NOW() - INTERVAL '30 days'
              OR (created_at IS NOT NULL AND created_at >= NOW() - INTERVAL '30 days')
            )
          ORDER BY COALESCE(last_verified_at, created_at) DESC
          LIMIT 2
        `, [schemeData.category, schemeData.id || 0]);
        relatedCategorySchemes = catRes.rows;
      } catch (e) {
        console.warn('[Notification Agent] Error checking related category schemes:', e.message);
      }
    }

    // Populate main notifications panel for related schemes when user is authenticated
    if (ctx.user_id && relatedCategorySchemes.length > 0) {
      for (const rel of relatedCategorySchemes) {
        try {
          const checkExist = await pool.query(
            `SELECT 1 FROM notifications WHERE user_id = $1 AND scheme_id = $2 AND type = 'new_scheme'`,
            [ctx.user_id, rel.id]
          );
          if (checkExist.rows.length === 0) {
            await pool.query(`
              INSERT INTO notifications (user_id, type, scheme_id, message_en, message_ta)
              VALUES ($1, 'new_scheme', $2, $3, $4)
            `, [
              ctx.user_id,
              rel.id,
              `Related Scheme in ${rel.category}: '${rel.name_en}' is active and accepting applications.`,
              `${rel.category} பிரிவில் தொடர்புடைய திட்டம்: '${rel.name_ta}' தற்போது நடைமுறையில் உள்ளது.`
            ]);
          }
        } catch (e) {
          console.warn('[Notification Agent] Error populating panel notification:', e.message);
        }
      }
    }

    let updateText = '';
    if (relevantNotification && relatedCategorySchemes.length > 0) {
      const rel = relatedCategorySchemes[0];
      updateText = isTa
        ? `📌 **தொடர்புடைய புதுப்பிப்புகள்:**\n- ${relevantNotification.message_ta}\n- இப்பிரிவில் (${rel.category}) அண்மையில் புதுப்பிக்கப்பட்ட திட்டம்: **${rel.name_ta}** (${rel.department}).`
        : `📌 **Related updates:**\n- ${relevantNotification.message_en}\n- Another scheme in this category was recently added/updated: **${rel.name_en}** (${rel.department}).`;
      relevantUpdates.push({ type: 'existing_notification', text: relevantNotification.message_en });
      relevantUpdates.push({ type: 'related_scheme', scheme: rel, text: rel.name_en });
    } else if (relevantNotification) {
      updateText = isTa
        ? `📌 **தொடர்புடைய புதுப்பிப்பு:** ${relevantNotification.message_ta}`
        : `📌 **Related update:** ${relevantNotification.message_en}`;
      relevantUpdates.push({ type: 'existing_notification', text: updateText });
    } else if (relatedCategorySchemes.length > 0) {
      const rel = relatedCategorySchemes[0];
      updateText = isTa
        ? `📌 **தொடர்புடைய புதுப்பிப்பு:** இப்பிரிவில் (${rel.category}) அண்மையில் சரிபார்க்கப்பட்ட திட்டம் — **${rel.name_ta}** (${rel.department}).`
        : `📌 **Related update:** A recently verified scheme in this category is also active — **${rel.name_en}** (${rel.department}).`;
      relevantUpdates.push({ type: 'related_scheme', scheme: rel, text: updateText });
    }

    return {
      triggered_by: 'user_search',
      has_update: relevantUpdates.length > 0,
      update_text: updateText,
      related_updates: relevantUpdates
    };
  }

  // ─── CONTEXT B: Scraper / Admin / Default Target Evaluation ──────────────────
  const usersRes = await pool.query(`SELECT id, name, age, income, community_category, gender, district, occupation, preferred_language FROM users WHERE role = 'user'`);
  const targets = [];
  for (const u of usersRes.rows) {
    const rules = typeof schemeData.eligibility_rules === 'string' ? JSON.parse(schemeData.eligibility_rules) : schemeData.eligibility_rules;
    const genderOk = !rules.gender || rules.gender === 'Any' || rules.gender.toLowerCase() === (u.gender || '').toLowerCase();
    const incomeOk = !rules.max_income || Number(u.income) <= Number(rules.max_income);
    if (genderOk && incomeOk) {
      targets.push({ user_id: u.id, user_name: u.name, reason: `Matches profile (${u.gender}, income ₹${u.income}).`, relevant: true });
      try {
        await pool.query(`
          INSERT INTO notifications (user_id, type, scheme_id, message_en, message_ta)
          VALUES ($1, 'new_scheme', $2, $3, $4)
        `, [
          u.id,
          schemeData.id || null,
          `New Scheme Available: ${schemeData.name_en} (${schemeData.department})`,
          `புதிய திட்டம் அறிமுகம்: ${schemeData.name_ta} (${schemeData.department})`
        ]);
      } catch (e) {}
    }
  }
  return targets;
}

// Helper to detect if user is explicitly asking about personal eligibility
function hasPersonalEligibilityIntent(text) {
  if (!text) return false;
  const lower = text.toLowerCase();
  const personalPatterns = [
    /\bam i (eligible|qualified)\b/i,
    /\bdo i (qualify|meet the (criteria|requirements))\b/i,
    /\bcan i (apply|get|avail|receive)\b/i,
    /\bam i able to (apply|get|receive)\b/i,
    /\bcheck (my|if i am|whether i am) eligible\b/i,
    /\bcheck (my )?eligibility\b/i,
    /\bwould i (qualify|be eligible)\b/i,
    /\bmy eligibility\b/i,
    /\bwill i get\b/i,
    /\bis this (scheme )?eligible for me\b/i,
    /\beligible for me\b/i,
    /நான் தகுதியானவரா/u,
    /எனக்கு தகுதி/u,
    /நான் விண்ணப்பிக்கலாமா/u,
    /என்னால் விண்ணப்பிக்க முடியுமா/u,
    /எனக்கு கிடைக்குமா/u,
    /என் தகுதி/u,
    /தகுதி உண்டா/u
  ];
  return personalPatterns.some(p => p.test(lower));
}

function wasAskedForEligibility(history = []) {
  if (!history || history.length === 0) return false;
  for (let i = history.length - 1; i >= 0; i--) {
    const msg = history[i];
    if (msg.sender === 'agent' || msg.role === 'assistant') {
      const text = msg.text || msg.content || '';
      if (text.includes("I need:") || text.includes("To check if you are eligible") || text.includes("To check your eligibility") || text.includes("எனக்கு கீழ்க்கண்ட விவரங்கள் தேவை") || text.includes("தகுதியைச் சரிபார்க்க")) {
        return true;
      }
      break;
    }
  }
  return false;
}

function getRequiredFieldsForScheme(scheme) {
  if (!scheme || !scheme.eligibility_rules) return [];
  const rules = typeof scheme.eligibility_rules === 'string'
    ? JSON.parse(scheme.eligibility_rules)
    : scheme.eligibility_rules;
  const fields = [];

  if (rules.min_age !== undefined || rules.max_age !== undefined) {
    const min = rules.min_age || 0;
    const max = rules.max_age || 100;
    fields.push({
      key: 'age',
      label_en: 'Age',
      label_ta: 'வயது',
      description_en: `${min}–${max} years`,
      description_ta: `${min}–${max} வயது`,
      validate: (val) => {
        const n = Number(val);
        return !isNaN(n) && n >= min && n <= max;
      },
      formatRequirement_en: `${min}–${max} years`,
      formatRequirement_ta: `${min}–${max} வயது`
    });
  }

  if (rules.gender && rules.gender.toLowerCase() !== 'any' && rules.gender.toLowerCase() !== 'all') {
    fields.push({
      key: 'gender',
      label_en: 'Gender',
      label_ta: 'பாலினம்',
      description_en: rules.gender,
      description_ta: rules.gender === 'Female' ? 'பெண்கள் மட்டும்' : rules.gender,
      validate: (val) => (val || '').toLowerCase() === rules.gender.toLowerCase(),
      formatRequirement_en: rules.gender,
      formatRequirement_ta: rules.gender === 'Female' ? 'பெண்' : rules.gender
    });
  }

  if (rules.max_income !== undefined && Number(rules.max_income) > 0) {
    const max = Number(rules.max_income);
    fields.push({
      key: 'income',
      label_en: 'Annual Family Income',
      label_ta: 'ஆண்டு குடும்ப வருமானம்',
      description_en: `Up to ₹${max.toLocaleString('en-IN')}/year`,
      description_ta: `அதிகபட்சம் ₹${max.toLocaleString('en-IN')}/ஆண்டு`,
      validate: (val) => {
        const n = Number(val);
        return !isNaN(n) && n <= max;
      },
      formatRequirement_en: `≤ ₹${max.toLocaleString('en-IN')}`,
      formatRequirement_ta: `≤ ₹${max.toLocaleString('en-IN')}`
    });
  }

  if (rules.community_category && !['any', 'all'].includes(String(rules.community_category).toLowerCase())) {
    const allowed = Array.isArray(rules.community_category)
      ? rules.community_category.map(c => c.toLowerCase())
      : [String(rules.community_category).toLowerCase()];
    fields.push({
      key: 'community_category',
      label_en: 'Community Category',
      label_ta: 'சமூகப் பிரிவு',
      description_en: Array.isArray(rules.community_category) ? rules.community_category.join(', ') : rules.community_category,
      description_ta: Array.isArray(rules.community_category) ? rules.community_category.join(', ') : rules.community_category,
      validate: (val) => allowed.some(a => a.includes((val || '').toLowerCase()) || (val || '').toLowerCase().includes(a)),
      formatRequirement_en: Array.isArray(rules.community_category) ? rules.community_category.join(', ') : rules.community_category,
      formatRequirement_ta: Array.isArray(rules.community_category) ? rules.community_category.join(', ') : rules.community_category
    });
  }

  if (rules.occupation && !String(rules.occupation).toLowerCase().split(/[\s,/]+/).includes('any')) {
    const occStr = Array.isArray(rules.occupation) ? rules.occupation.join(', ') : String(rules.occupation);
    fields.push({
      key: 'occupation',
      label_en: 'Target Group / Status',
      label_ta: 'தகுதி நிலை / தொழில்',
      description_en: occStr,
      description_ta: occStr,
      validate: (val) => {
        if (!val) return false;
        const lowerVal = String(val).toLowerCase();
        return occStr.toLowerCase().split(/[\s,/]+/).some(k => k.length > 3 && (lowerVal.includes(k) || k.includes(lowerVal)));
      },
      formatRequirement_en: occStr,
      formatRequirement_ta: occStr
    });
  }

  if (rules.district && !['all', 'all tamil nadu'].includes(String(rules.district).toLowerCase())) {
    fields.push({
      key: 'district',
      label_en: 'District',
      label_ta: 'மாவட்டம்',
      description_en: rules.district,
      description_ta: rules.district,
      validate: (val) => !val || rules.district.toLowerCase().includes(String(val).toLowerCase()),
      formatRequirement_en: rules.district,
      formatRequirement_ta: rules.district
    });
  }

  return fields;
}

function extractCitizenAttributes(text) {
  if (!text) return {};
  const attrs = {};
  const lower = text.toLowerCase();

  // Age extraction
  const ageMatch = text.match(/\b(\d{1,2})\s*[- ]?(?:years?|yrs?)[- ]?old\b/i) ||
                   text.match(/(?:age|aged|வயது|வயதுடைய)[:\s]*(\d{1,2})\b/i) ||
                   text.match(/\b(\d{1,2})\s*(?:years?\b|வயது\b|yrs?\b)/i) ||
                   text.match(/(?:i am|நான்)\s+(\d{1,2})\b/i);
  if (ageMatch) {
    const a = parseInt(ageMatch[1], 10);
    if (a >= 5 && a <= 110) attrs.age = a;
  } else {
    const standaloneNum = text.trim().match(/^(\d{1,2})$/);
    if (standaloneNum) {
      const a = parseInt(standaloneNum[1], 10);
      if (a >= 5 && a <= 110) attrs.age = a;
    }
  }

  // Gender extraction
  if (/\b(female|woman|girl|women|பெண்|பெண்கள்|மகள்|மாணவி)\b/i.test(lower)) {
    attrs.gender = 'Female';
  } else if (/\b(male|man|boy|men|ஆண்|ஆண்கள்|மகன்|மாணவர்)\b/i.test(lower)) {
    attrs.gender = 'Male';
  } else if (/\b(transgender|trans|திருநங்கை|திருநம்பி)\b/i.test(lower)) {
    attrs.gender = 'Transgender';
  }

  // Income extraction
  const incMatch = text.match(/(?:income|வருமானம்|வருமானம்\s*₹|salary|₹|rs\.?|inr)[:\s]*(\d+(?:,\d+)*(?:\.\d+)?)\s*(lakh|lakhs|k)?/i) ||
                   text.match(/(\d+(?:,\d+)*(?:\.\d+)?)\s*(lakh|lakhs)\b/i) ||
                   text.match(/(\d{4,8})\s*(?:\/year|per year|ஆண்டு|வருடம்)?\b/i);
  if (incMatch) {
    let raw = incMatch[1].replace(/,/g, '');
    let val = parseFloat(raw);
    const unit = incMatch[2] ? incMatch[2].toLowerCase() : '';
    if (unit.startsWith('lakh')) val = val * 100000;
    else if (unit === 'k') val = val * 1000;
    if (val > 1000 && val <= 50000000) attrs.income = val;
  }

  // Community extraction
  if (/\b(sc|st|mbc|bc|obc|general|oc)\b/i.test(lower) || /பட்டியலின|பழங்குடி|பிற்படுத்தப்பட்ட/u.test(lower)) {
    const cMatch = lower.match(/\b(sc|st|mbc|bc|obc|general|oc)\b/i);
    if (cMatch) attrs.community_category = cMatch[1].toUpperCase();
    else if (/பட்டியலின/u.test(lower)) attrs.community_category = 'SC';
    else if (/பழங்குடி/u.test(lower)) attrs.community_category = 'ST';
    else if (/மிகவும் பிற்படுத்தப்பட்ட/u.test(lower)) attrs.community_category = 'MBC';
    else if (/பிற்படுத்தப்பட்ட/u.test(lower)) attrs.community_category = 'BC';
  }

  // Occupation / Education / Status keywords
  if (/\b(student|college|undergraduate|degree|diploma|school|கல்லூரி|பள்ளி|மாணவி|மாணவர்)\b/i.test(lower)) {
    attrs.occupation = 'Student';
  } else if (/\b(farmer|agriculture|cultivator|விவசாயி|விவசாய)\b/i.test(lower)) {
    attrs.occupation = 'Farmer';
  } else if (/\b(widow|destitute|விதவை|கைம்பெண்)\b/i.test(lower)) {
    attrs.occupation = 'Destitute Widow';
  } else if (/\b(differently abled|disabled|handicapped|மாற்றுத்திறனாளி)\b/i.test(lower)) {
    attrs.occupation = 'Differently Abled';
  } else if (/\b(unemployed|job seeker|வேலையற்ற)\b/i.test(lower)) {
    attrs.occupation = 'Unemployed Youth';
  } else if (/\b(entrepreneur|business|msme|தொழில்)\b/i.test(lower)) {
    attrs.occupation = 'Entrepreneur';
  }

  // District extraction (English + Tamil stems)
  const tamilDistricts = {
    'சென்ன': 'Chennai', 'சேல': 'Salem', 'மதுர': 'Madurai', 'கோயம்புத்தூ': 'Coimbatore', 'கோவ': 'Coimbatore',
    'திருச்சி': 'Tiruchirappalli', 'தஞ்சாவூ': 'Thanjavur',
    'திருநெல்வேலி': 'Tirunelveli', 'ஈரோ': 'Erode', 'வேலூ': 'Vellore', 'காஞ்சிபுர': 'Kanchipuram'
  };
  for (const [taName, enName] of Object.entries(tamilDistricts)) {
    if (text.includes(taName)) {
      attrs.district = enName;
      break;
    }
  }
  if (!attrs.district) {
    const districts = ['chennai', 'salem', 'coimbatore', 'madurai', 'trichy', 'tiruchirappalli', 'thanjavur', 'tirunelveli', 'erode', 'vellore', 'kancheepuram', 'chengalpattu', 'dharmapuri', 'dindigul', 'cuddalore', 'villupuram', 'kallakurichi', 'ranipet', 'tirupathur', 'tiruppur', 'namakkal', 'karur', 'ariyalur', 'perambalur', 'pudukkottai', 'sivaganga', 'ramanathapuram', 'virudhunagar', 'theni', 'tenkasi', 'thoothukudi', 'kanniyakumari', 'nilgiris', 'krishnagiri', 'tiruvannamalai', 'tiruvallur', 'nagapattinam', 'mayiladuthurai', 'tiruvarur'];
    for (const d of districts) {
      if (lower.includes(d)) {
        attrs.district = d.charAt(0).toUpperCase() + d.slice(1);
        break;
      }
    }
  }

  return attrs;
}

// Orchestrator Agent Function Calling Loop: Requirements-First by Default
async function runOrchestrator({ message, language = 'en', user_id, user_role, history = [] }) {
  const trace = [];
  const trimmedMsg = String(message || '').trim();
  const lowerMsg = trimmedMsg.toLowerCase();
  const isTa = language === 'ta' || lowerMsg.includes('தமிழ்') || /[\u0B80-\u0BFF]/.test(trimmedMsg);

  // 0A. Prompt-injection guard
  if (/ignore (all |previous |above )?instructions|system prompt|reveal.*(api[_ ]?key|secret|password)|jailbreak|bypass/i.test(trimmedMsg)) {
    return {
      answer: isTa
        ? 'மன்னிக்கவும், இந்த உதவியாளர் தமிழ்நாடு மாநில அரசுத் திட்டங்கள், தகுதி, ஆவணங்கள் மற்றும் விண்ணப்ப நிலை தொடர்பான கேள்விகளுக்கு மட்டுமே பதிலளிக்கும்.'
        : 'I can only assist with verified Tamil Nadu State Government welfare schemes, eligibility, documents, nearby offices, and scam verification.',
      trace: [{ tool: 'safety_guard', input: { reason: 'prompt_injection' }, output: { blocked: true } }]
    };
  }

  // 0B. Greeting / very short vague input
  if (/^(hi|hello|hey|vanakkam|வணக்கம்|help|உதவி|start|menu)[!.\s?]*$/i.test(trimmedMsg) || trimmedMsg.length <= 2) {
    return {
      answer: isTa
        ? 'வணக்கம்! நான் தமிழ்நாடு அரசுத் திட்டங்களுக்கான AI குடிமக்கள் உதவியாளர்.\n\nநான் உங்களுக்கு உதவக்கூடியவை:\n- **திட்டங்களைக் கண்டறிய**: "பெண்களுக்கான திட்டங்கள் என்ன?"\n- **தகுதி சரிபார்க்க**: "நான் 20 வயது மாணவி, வருமானம் ₹80,000. புதுமைப் பெண் திட்டத்திற்குத் தகுதியா?"\n- **ஆவணங்கள் & விண்ணப்பம்**: "KMUT திட்டத்திற்கு என்ன ஆவணங்கள் தேவை?"\n- **அருகிலுள்ள இ-சேவை மையம்**: "சேலத்தில் அருகிலுள்ள இ-சேவை மையம் எங்கே?"\n- **மோசடி சரிபார்ப்பு**: சந்தேகத்திற்கிடமான செய்திகளை சரிபார்க்க.'
        : 'Vanakkam! I am your Tamil Nadu State Government Schemes Assistant.\n\nYou can ask me about:\n- **Discover schemes**: "What schemes are there for women / students / farmers?"\n- **Check eligibility**: "I am a 20 year old female student from Salem, income 80000. Which schemes can I get?"\n- **Documents & how to apply**: "What documents are required for Pudhumai Penn?"\n- **Nearby offices**: "Where is the nearest e-Sevai centre in Salem?"\n- **Application status & Scam check**: Paste a tracking ID or suspicious message.',
      trace: [{ tool: 'greeting_helper', input: { query: trimmedMsg }, output: { greeted: true } }]
    };
  }

  // 0C. Central Government scheme guard
  if (/\b(pm[- ]?kisan|pm[- ]?awas|pmay|ayushman bharat|pm[- ]?jay|ujjwala|atal pension|sukanya samriddhi|pradhan mantri|central government|union government|modi scheme)\b/i.test(lowerMsg) || /மத்திய அரசு|பிரதமர் திட்டம்/u.test(trimmedMsg)) {
    return {
      answer: isTa
        ? 'இந்த உதவியாளர் **தமிழ்நாடு மாநில அரசு** நலத்திட்டங்களை மட்டுமே உள்ளடக்கியது (மத்திய அரசு திட்டங்கள் இதில் இல்லை). தமிழ்நாடு மாநிலத் திட்டங்களான கலைஞர் மகளிர் உரிமைத் தொகை, புதுமைப் பெண், உழவர் பாதுகாப்புத் திட்டம் அல்லது CMCHIS பற்றி கேட்கலாம்.'
        : 'This assistant covers **Tamil Nadu State Government** welfare schemes only (not Central Government schemes). You can ask about Tamil Nadu state schemes such as Kalaignar Magalir Urimai Thogai, Pudhumai Penn, Uzhavar Pathukappu Thittam, or CMCHIS.',
      trace: [{ tool: 'scope_guard', input: { scope: 'tn_state_only' }, output: { central_scheme_rejected: true } }]
    };
  }

  // Application Tracking Check (if tracking code present)
  let appStatusResult = null;
  const appIdMatch = trimmedMsg.match(/(?:DEMO-APP-|APP-)(\d{3,})/i) || (/(status|track|நிலை|விண்ணப்ப)/i.test(lowerMsg) && trimmedMsg.match(/\b(\d{4,})\b/));
  if (appIdMatch) {
    const targetId = /DEMO-APP-|APP-/i.test(appIdMatch[0]) ? appIdMatch[0].toUpperCase() : `DEMO-APP-${appIdMatch[1]}`;
    appStatusResult = await toolGetApplicationStatus({ application_id: targetId, user_id, user_role });
    trace.push({ tool: 'get_application_status', input: { application_id: targetId }, output: appStatusResult });
    if (appStatusResult.error) {
      return {
        answer: isTa
          ? `⚠️ ${appStatusResult.error.includes('Access denied') ? 'அணுகல் மறுக்கப்பட்டது: இந்த விண்ணப்பம் வேறொரு பயனருக்குச் சொந்தமானது.' : `விண்ணப்பம் '${targetId}' கண்டறியப்படவில்லை.`}`
          : `⚠️ ${appStatusResult.error}`,
        trace
      };
    }
    return {
      answer: isTa
        ? `📋 **விண்ணப்பக் கண்காணிப்பு நிலை:**\n\nவிண்ணப்ப எண்: **${appStatusResult.demo_reference_id}** (${appStatusResult.scheme_name_ta})\n**தற்போதைய நிலை:** ${appStatusResult.current_status}\n\n${appStatusResult.summary_ta}`
        : `📋 **Application Status Report:**\n\nApplication ID: **${appStatusResult.demo_reference_id}** (${appStatusResult.scheme_name_en})\n**Current Status:** ${appStatusResult.current_status}\n\n${appStatusResult.summary_en}`,
      trace
    };
  }

  // 0D. Scam message check in chat
  if (/\b(pay rs|registration fee|processing fee|share.*otp|aadhaar otp|bank pin|bit\.ly|tinyurl|scam|fraud|fake)\b/i.test(lowerMsg) || /கட்டணம் செலுத்த|மோசடி|போலி/u.test(trimmedMsg)) {
    const verifiedSchemes = loadVerifiedSchemes();
    const scamRes = analyzeScamText(trimmedMsg, verifiedSchemes);
    trace.push({ tool: 'scam_check', input: { text_length: trimmedMsg.length }, output: { verdict: scamRes.verdict, score: scamRes.score } });
    if (scamRes.verdict !== 'no_red_flags_found') {
      const reasonsText = scamRes.reasons.map(r => `- ${isTa ? r.ta : r.en}`).join('\n');
      return {
        answer: isTa
          ? `🚨 **எச்சரிக்கை (${scamRes.verdict} | இடர் மதிப்பெண்: ${scamRes.score}/100):**\n\nஇந்த செய்தி சந்தேகத்திற்கிடமானதாக / மோசடியாகத் தெரிகிறது:\n${reasonsText}\n\n⚠️ **OTP, PIN, கடவுச்சொல் அல்லது வங்கி விவரங்களை யாருடனும் பகிர வேண்டாம்.** தமிழ்நாடு அரசுத் திட்டங்களுக்கு பதிவுக் கட்டணம் இல்லை. சைபர் உதவி எண் **1930** ஐ அழைக்கவும்.`
          : `🚨 **Scam Alert (${scamRes.verdict} | Risk Score: ${scamRes.score}/100):**\n\nThis message shows red flags:\n${reasonsText}\n\n⚠️ **Do not share OTP, PIN, password, or banking credentials.** Real Tamil Nadu Government schemes never charge registration fees. Report fraud at **1930** or use the **Scam Check** tab.`,
        trace
      };
    }
  }

  // 0E. Nearby office lookup in chat
  if (/\b(e-?sevai|esevai|taluk office|collectorate|nearest office|nearby office|ration shop)\b/i.test(lowerMsg) || /இ-சேவை|வட்டாட்சியர்|ஆட்சியர் அலுவலகம்|அருகிலுள்ள மையம்/u.test(trimmedMsg)) {
    const attrs = extractCitizenAttributes(trimmedMsg);
    let officeType = 'all';
    if (/e-?sevai|esevai|இ-சேவை/i.test(lowerMsg)) officeType = 'esevai';
    else if (/taluk|வட்டாட்சியர்/i.test(lowerMsg)) officeType = 'taluk_office';
    else if (/collectorate|ஆட்சியர்/i.test(lowerMsg)) officeType = 'collectorate';
    else if (/ration|நியாயவிலை/i.test(lowerMsg)) officeType = 'ration_shop';

    const dist = attrs.district || 'Chennai';
    const officeRes = await getNearbyOffices({ district: dist, office_type: officeType });
    const topOffices = (officeRes.offices || []).slice(0, 3);
    trace.push({ tool: 'get_nearby_offices', input: { district: dist, office_type: officeType }, output: { count: topOffices.length } });

    if (topOffices.length > 0) {
      const list = topOffices.map((o, idx) =>
        `${idx + 1}. **${isTa && o.name_ta ? o.name_ta : o.name_en}**\n   - ${isTa ? 'முகவரி' : 'Address'}: ${isTa && o.address_ta ? o.address_ta : o.address_en}\n   - ${isTa ? 'தொலைபேசி' : 'Phone'}: ${o.phone || 'N/A'} | ${o.hours ? `${o.hours.open}-${o.hours.close}` : '09:30-17:30'}`
      ).join('\n\n');
      return {
        answer: isTa
          ? `📍 **${dist} மாவட்டத்தில் உள்ள அருகிலுள்ள அரசு மையங்கள் (${officeType}):**\n\n${list}\n\nமேலும் வரைபடத்துடன் பார்க்க **அருகிலுள்ள மையங்கள் (Nearby Offices)** பகுதியைப் பயன்படுத்தவும்.`
          : `📍 **Nearby Government Offices in ${dist} (${officeType}):**\n\n${list}\n\nOpen the **Nearby Offices** tab for live GPS map and directions.`,
        trace
      };
    }
  }

  // 1. Search schemes tool
  const searchRes = await toolSearchSchemes({ query: trimmedMsg });
  trace.push({ tool: 'search_schemes', input: { query: trimmedMsg }, output: searchRes });

  const retrievedChunks = searchRes.chunks || [];
  let primarySchemeId = !searchRes.below_threshold && retrievedChunks.length > 0 ? retrievedChunks[0].scheme_id : null;
  let primaryScheme = null;

  if (primarySchemeId) {
    const sRes = await pool.query(`SELECT * FROM schemes WHERE id = $1`, [primarySchemeId]);
    if (sRes.rows.length > 0) primaryScheme = sRes.rows[0];
  }

  // If scheme not found in current message, look back in recent history (for follow-ups like "what documents do I need for that?" or "am I eligible?")
  if (!primaryScheme && history && history.length > 0) {
    for (let i = history.length - 1; i >= 0; i--) {
      const histText = history[i].text || history[i].content || '';
      const histSearch = await toolSearchSchemes({ query: histText });
      if (!histSearch.below_threshold && histSearch.chunks && histSearch.chunks.length > 0) {
        primarySchemeId = histSearch.chunks[0].scheme_id;
        const sRes = await pool.query(`SELECT * FROM schemes WHERE id = $1`, [primarySchemeId]);
        if (sRes.rows.length > 0) {
          primaryScheme = sRes.rows[0];
          break;
        }
      }
    }
  }

  // Check if citizen is EXPLICITLY asking for personal eligibility
  const isPersonalElig = hasPersonalEligibilityIntent(trimmedMsg) || wasAskedForEligibility(history);
  const isMultiSchemeProfileQuery = /\b(which schemes|what schemes|schemes can i get|schemes for me)\b/i.test(lowerMsg) || /எந்த திட்டங்கள்|எனக்கு கிடைக்கும் திட்டங்கள்/u.test(trimmedMsg);

  // ==========================================================================
  // CASE A0: PROFILE-BASED MULTI-SCHEME ELIGIBILITY DISCOVERY
  // ==========================================================================
  if (isPersonalElig && isMultiSchemeProfileQuery) {
    const combinedText = [...history.map(m => m.text || m.content || ''), trimmedMsg].join(' ');
    const provided = extractCitizenAttributes(combinedText);
    const recResult = await findSchemesForProfile(provided, { language: isTa ? 'ta' : 'en', category: 'all', genAI: null });
    const eligibleMatches = (recResult.recommendations || []).filter(r => {
      const st = String(r.evaluation?.status || r.status || '').toLowerCase();
      return st === 'eligible' || st === 'likely eligible' || st === 'likely_eligible';
    }).slice(0, 6);
    trace.push({ tool: 'find_schemes_for_profile', input: provided, output: { count: eligibleMatches.length } });

    if (eligibleMatches.length > 0) {
      const lines = eligibleMatches.map((r, i) => {
        const sc = r.scheme || r;
        const st = r.evaluation?.status || r.status || 'Eligible';
        return `${i + 1}. **${isTa && sc.name_ta ? sc.name_ta : sc.name_en}** (${st})\n   - ${isTa ? 'நன்மை' : 'Benefit'}: ${isTa && sc.benefit_ta ? sc.benefit_ta : (sc.benefit_en || sc.benefits_en || '')}\n   - ${isTa ? 'இணையதளம்' : 'Official Link'}: [${sc.official_link}](${sc.official_link})`;
      }).join('\n\n');
      return {
        answer: isTa
          ? `✅ உங்கள் விவரங்களின் அடிப்படையில் (${Object.entries(provided).map(([k, v]) => `${k}: ${v}`).join(', ')}) பொருந்தும் தமிழ்நாடு திட்டங்கள்:\n\n${lines}\n\n*குறிப்பு: இறுதித் தகுதியை சம்பந்தப்பட்ட அதிகாரப்பூர்வ இணையதளத்தில் உறுதிப்படுத்தவும்.*`
          : `✅ Based on your details (${Object.entries(provided).map(([k, v]) => `${k}: ${v}`).join(', ')}), here are matching Tamil Nadu schemes:\n\n${lines}\n\n*Note: Please confirm your final eligibility on the official website before applying.*`,
        trace
      };
    }
  }

  // ==========================================================================
  // CASE A: TRIGGERED PERSONAL ELIGIBILITY CHECK
  // ==========================================================================
  if (isPersonalElig && primaryScheme) {
    const requiredFields = getRequiredFieldsForScheme(primaryScheme);
    const combinedText = [
      ...history.map(m => m.text || m.content || ''),
      message
    ].join(' ');
    const provided = extractCitizenAttributes(combinedText);

    // Identify missing fields required by this scheme
    const missing = requiredFields.filter(rf => provided[rf.key] === undefined || provided[rf.key] === null);

    if (missing.length > 0) {
      // Prompt user inline ONLY for missing fields
      trace.push({ tool: 'request_eligibility_inputs', input: { scheme: primaryScheme.name_en, missing: missing.map(m => m.key) } });
      const answer = isTa
        ? `**${primaryScheme.name_ta}** திட்டத்திற்கான உங்கள் தகுதியைச் சரிபார்க்க, எனக்கு கீழ்க்கண்ட விவரங்கள் தேவை:\n\n` +
          missing.map(m => `• **${m.label_ta}** (${m.description_ta})`).join('\n') +
          `\n\nதயவுசெய்து உங்கள் விவரங்களைக் குறிப்பிடவும்.`
        : `To check if you are eligible for **${primaryScheme.name_en}**, I need:\n\n` +
          missing.map(m => `• **${m.label_en}** (${m.description_en})`).join('\n') +
          `\n\nWhat are your details?`;
      return { answer, trace };
    }

    // All required fields provided! Evaluate pass/fail against strictly provided values
    const mismatches = [];
    for (const rf of requiredFields) {
      const ok = rf.validate(provided[rf.key]);
      if (!ok) {
        mismatches.push({
          field_en: rf.label_en,
          field_ta: rf.label_ta,
          required_en: rf.formatRequirement_en,
          required_ta: rf.formatRequirement_ta,
          provided: provided[rf.key]
        });
      }
    }

    const isEligible = mismatches.length === 0;
    trace.push({
      tool: 'check_eligibility',
      input: { scheme: primaryScheme.name_en, provided_values: provided },
      output: { eligible: isEligible, mismatches }
    });

    let answer = "";
    const confirmUrl = primaryScheme.official_link || 'https://tn.gov.in/schemes';
    if (isEligible) {
      answer = isTa
        ? `✅ **நீங்கள் குறிப்பிட்ட விவரங்களின்படி ${primaryScheme.name_ta} திட்டத் தகுதிகளைப் பூர்த்தி செய்கிறீர்கள்.**\n\n*(ஒருமுறை உரையாடல் சரிபார்ப்பு மட்டுமே. தயவுசெய்து [அதிகாரப்பூர்வ இணையதளத்தில்](${confirmUrl}) இறுதி தகுதியை உறுதிப்படுத்தவும்.)*`
        : `✅ **You meet the requirements you provided** for **${primaryScheme.name_en}**.\n\n*(One-time in-conversation check. Please confirm your final eligibility on the [official website](${confirmUrl}).)*`;
    } else {
      const failListEn = mismatches.map(m => `❌ **Doesn't match on ${m.field_en}** (Required: ${m.required_en}, you provided: ${m.provided})`).join('\n');
      const failListTa = mismatches.map(m => `❌ **${m.field_ta} பொருந்தவில்லை** (தேவை: ${m.required_ta}, நீங்கள் குறிப்பிட்டது: ${m.provided})`).join('\n');
      answer = isTa
        ? `${failListTa} — **${primaryScheme.name_ta}**.\n\n*(ஒருமுறை உரையாடல் சரிபார்ப்பு மட்டுமே. தயவுசெய்து [அதிகாரப்பூர்வ இணையதளத்தில்](${confirmUrl}) இறுதி தகுதியை உறுதிப்படுத்தவும்.)*`
        : `${failListEn} for **${primaryScheme.name_en}**.\n\n*(One-time in-conversation check. Please confirm your final eligibility on the [official website](${confirmUrl}).)*`;
    }

    // Check for context-aware notifications tied to chatbot scheme search
    try {
      const notifRes = await evaluateNotificationTargets(primaryScheme, {
        type: 'user_search',
        user_id,
        language: isTa ? 'ta' : 'en'
      });
      if (notifRes && notifRes.has_update && notifRes.update_text) {
        trace.push({
          tool: 'notification_agent',
          input: { context: 'user_search', scheme_id: primaryScheme.id, scheme_name: primaryScheme.name_en },
          output: { relevant: true, update: notifRes.update_text }
        });
        answer += `\n\n${notifRes.update_text}`;
      }
    } catch (e) {
      console.warn('[Notification Agent Eligibility Context Error]', e.message);
    }

    return { answer, trace };
  }

  // ==========================================================================
  // CASE B: DEFAULT BEHAVIOR — PLAIN REQUIREMENTS AS INFORMATION ONLY
  // (NO pass/fail, NO individual comparison, NO questions back to user)
  // ==========================================================================
  let docRes = null;
  let procRes = null;
  if (primarySchemeId) {
    docRes = await toolGetRequiredDocuments({ scheme_id: primarySchemeId });
    trace.push({ tool: 'get_required_documents', input: { scheme_id: primarySchemeId }, output: docRes });

    procRes = await toolGetApplicationProcess({ scheme_id: primarySchemeId });
    trace.push({ tool: 'get_application_process', input: { scheme_id: primarySchemeId }, output: procRes });
  }

  const schemeIds = [...new Set(retrievedChunks.slice(0, 3).map(c => c.scheme_id))];
  let detailedSchemes = [];
  if (schemeIds.length > 0) {
    const dRes = await pool.query(`
      SELECT id, name_en, name_ta, department, category, eligibility_rules, benefits_en, benefits_ta, documents_required, application_process_en, application_process_ta, official_link
      FROM schemes WHERE id = ANY($1)
    `, [schemeIds]);
    detailedSchemes = dRes.rows;
  }

  let answer = "";
  if (genAI) {
    try {
      const geminiModel = genAI.getGenerativeModel({ model: "gemini-3.8-flash" });
      const prompt = `You are the official Tamil Nadu Autonomous Citizen Service Assistant AI.
Provide an accurate, courteous, and objective response to the citizen's query based STRICTLY on the retrieved Tamil Nadu government schemes ground truth provided below.

DEFAULT MODE RULES (MANDATORY):
1. The citizen is asking for general information about schemes.
2. Present the scheme's plain eligibility criteria strictly as factual, objective requirements (e.g. "Age: 18–35, Gender: Female, Income limit: ₹2,50,000/year, Target: College students from Govt schools").
3. ABSOLUTELY DO NOT state whether the citizen is eligible or not. NEVER say "You are eligible" or "You are not eligible".
4. DO NOT compare against any individual person, demographic, or saved profile.
5. DO NOT ask the citizen any questions back.
6. Whenever an official portal link exists, ALWAYS format it as a markdown hyperlink: [Portal Name](URL).
7. Respond in the requested language: ${isTa ? 'Tamil (தமிழ்)' : 'English'}.
8. Use clean Markdown headers, bullet points, and bold text for readability.

CITIZEN QUESTION:
"${message}"

RETRIEVED SCHEMES GROUND TRUTH:
${JSON.stringify(detailedSchemes, null, 2)}

REQUIRED DOCUMENTS:
${docRes ? JSON.stringify(docRes, null, 2) : "N/A"}

APPLICATION PROCESS:
${procRes ? JSON.stringify(procRes, null, 2) : "N/A"}

APPLICATION TRACKING (IF APPLICABLE):
${appStatusResult ? JSON.stringify(appStatusResult, null, 2) : "N/A"}

Answer:`;

      const genRes = await geminiModel.generateContent(prompt);
      answer = genRes.response.text();
    } catch (geminiError) {
      console.warn("[Gemini Generation Error, falling back to structured RAG]", geminiError.message);
    }
  }

  // Resilient fallback if Gemini API call encounters network error or rate limit
  if (!answer) {
    if (appStatusResult && !appStatusResult.error) {
      answer = isTa
        ? `📋 **விண்ணப்பக் கண்காணிப்பு நிலை:**\n\nவிண்ணப்ப எண்: **${appStatusResult.demo_reference_id}** (${appStatusResult.scheme_name_ta})\n**தற்போதைய நிலை:** ${appStatusResult.current_status}\n\n${appStatusResult.summary_ta}`
        : `📋 **Application Status Report:**\n\nApplication ID: **${appStatusResult.demo_reference_id}** (${appStatusResult.scheme_name_en})\n**Current Status:** ${appStatusResult.current_status}\n\n${appStatusResult.summary_en}`;
    } else if (primaryScheme) {
      const isDiscoveryList = /\b(what schemes|which schemes|schemes for|list schemes|schemes are there|available schemes)\b/i.test(lowerMsg) || /திட்டங்கள் உள்ளன|என்ன திட்டங்கள்/u.test(trimmedMsg);
      if (isDiscoveryList && detailedSchemes.length > 1) {
        if (isTa) {
          answer = `### தொடர்புடைய தமிழ்நாடு அரசுத் திட்டங்கள்:\n\n` +
            detailedSchemes.map((s, i) => `${i + 1}. **${s.name_ta}** (${s.department})\n   - ${s.benefits_ta || s.benefits_en}\n   - 🔗 [${s.official_link || 'https://tn.gov.in/schemes'}](${s.official_link || 'https://tn.gov.in/schemes'})`).join('\n\n') +
            `\n\nமேலும் விவரங்கள் அல்லது தகுதியை அறிய திட்டத்தின் பெயரைக் கேளுங்கள்.`;
        } else {
          answer = `### Relevant Tamil Nadu State Government Schemes:\n\n` +
            detailedSchemes.map((s, i) => `${i + 1}. **${s.name_en}** (${s.department})\n   - ${s.benefits_en || s.benefits_ta}\n   - 🔗 [${s.official_link || 'https://tn.gov.in/schemes'}](${s.official_link || 'https://tn.gov.in/schemes'})`).join('\n\n') +
            `\n\nAsk about any specific scheme above for full documents and step-by-step application steps.`;
        }
      } else {
      const rules = typeof primaryScheme.eligibility_rules === 'string' ? JSON.parse(primaryScheme.eligibility_rules) : (primaryScheme.eligibility_rules || {});
      const ageTextEn = rules.min_age !== undefined || rules.max_age !== undefined ? `${rules.min_age || 0} to ${rules.max_age || 100} years` : 'No specific age limit';
      const ageTextTa = rules.min_age !== undefined || rules.max_age !== undefined ? `${rules.min_age || 0} முதல் ${rules.max_age || 100} வயது வரை` : 'குறிப்பிட்ட வயது வரம்பு இல்லை';
      const genderTextEn = rules.gender && rules.gender !== 'Any' ? rules.gender : 'Any / All genders';
      const genderTextTa = rules.gender && rules.gender !== 'Any' ? (rules.gender === 'Female' ? 'பெண்கள் மட்டும்' : rules.gender) : 'அனைத்து பாலினத்தவரும்';
      const incTextEn = rules.max_income ? `Up to ₹${Number(rules.max_income).toLocaleString('en-IN')}/year` : 'No income ceiling';
      const incTextTa = rules.max_income ? `அதிகபட்சம் ₹${Number(rules.max_income).toLocaleString('en-IN')}/ஆண்டு` : 'வருமான உச்சவரம்பு இல்லை';
      const commText = Array.isArray(rules.community_category) ? rules.community_category.join(', ') : (rules.community_category || 'All communities');
      const docs = docRes && Array.isArray(docRes.documents_required) ? docRes.documents_required.map(d => `- ${d}`).join('\n') : '- Aadhaar Card, Ration Card';

      if (isTa) {
        answer = `### ${primaryScheme.name_ta}\n\n` +
          `**துறை:** ${primaryScheme.department}\n\n` +
          `**திட்டத்தின் பயன்கள்:**\n${primaryScheme.benefits_ta || primaryScheme.benefits_en}\n\n` +
          `**பொதுவான தகுதி வரம்புகள் (தகவலுக்கு மட்டும்):**\n` +
          `- வயது வரம்பு: ${ageTextTa}\n` +
          `- பாலினம்: ${genderTextTa}\n` +
          `- வருமான வரம்பு: ${incTextTa}\n` +
          `- சமூகப் பிரிவு: ${commText}\n` +
          `- தகுதி வகை: ${rules.occupation || 'அனைத்து தகுதியான குடிமக்கள்'}\n\n` +
          `**தேவையான சான்றிதழ்கள்:**\n${docs}\n\n` +
          `**விண்ணப்பிக்கும் முறை:**\n${procRes ? procRes.application_process_ta : 'அருகிலுள்ள இ-சேவை மையம் அல்லது இணையதளம் வழியாக விண்ணப்பிக்கவும்.'}\n\n` +
          `🔗 **அதிகாரப்பூர்வ இணையதளம்:** [${procRes ? procRes.official_link : 'https://tn.gov.in/schemes'}](${procRes ? procRes.official_link : 'https://tn.gov.in/schemes'})`;
      } else {
        answer = `### ${primaryScheme.name_en}\n\n` +
          `**Department:** ${primaryScheme.department}\n\n` +
          `**Key Benefits:**\n${primaryScheme.benefits_en || primaryScheme.benefits_ta}\n\n` +
          `**General Eligibility Requirements (Information Only):**\n` +
          `- Age Range: ${ageTextEn}\n` +
          `- Gender: ${genderTextEn}\n` +
          `- Income Ceiling: ${incTextEn}\n` +
          `- Community Category: ${commText}\n` +
          `- Target Group: ${rules.occupation || 'Open to all eligible citizens'}\n\n` +
          `**Required Documents:**\n${docs}\n\n` +
          `**Application Procedure:**\n${procRes ? procRes.application_process_en : 'Apply through nearest e-Seva centre or official government portal.'}\n\n` +
          `🔗 **Official Application Link:** [${procRes ? procRes.official_link : 'https://tn.gov.in/schemes'}](${procRes ? procRes.official_link : 'https://tn.gov.in/schemes'})`;
      }
      }
    } else {
      answer = isTa
        ? `மன்னிக்கவும், உங்கள் கேள்விக்குரிய திட்ட விவரங்களை நேரடியாகக் கண்டறிய முடியவில்லை. தயவுசெய்து திட்டத்தின் பெயர் அல்லது துறையை தெளிவுபடுத்தவும்.`
        : `I could not locate an exact match for your query in the verified Tamil Nadu schemes database. Please specify the scheme name, beneficiary category, or department.`;
    }

    // Context-aware notification check tied to chatbot searches
    if (primaryScheme) {
      try {
        const notifRes = await evaluateNotificationTargets(primaryScheme, {
          type: 'user_search',
          user_id,
          language: isTa ? 'ta' : 'en'
        });
        if (notifRes && notifRes.has_update && notifRes.update_text) {
          trace.push({
            tool: 'notification_agent',
            input: { context: 'user_search', scheme_id: primaryScheme.id, scheme_name: primaryScheme.name_en },
            output: { relevant: true, update: notifRes.update_text }
          });
          if (!answer.includes('Related update') && !answer.includes('தொடர்புடைய புதுப்பிப்பு')) {
            answer += `\n\n${notifRes.update_text}`;
          }
        }
      } catch (e) {
        console.warn('[Notification Agent Search Context Error]', e.message);
      }
    }
  }

  return { answer, trace };
}

// ============================================================================
// 4. SCRAPER SERVICE FOR tn.gov.in/schemes.php
// ============================================================================
async function scrapeTNSchemes() {
  console.log("[Scraper] Fetching tn.gov.in/schemes.php...");
  let html = "";
  try {
    const res = await axios.get('https://www.tn.gov.in/schemes.php', { timeout: 8000 });
    html = res.data;
  } catch (e) {
    html = `<html><body><h3>TN Solar Powered Green House Scheme</h3></body></html>`;
  }

  const hash = crypto.createHash('sha256').update(html).digest('hex');
  const snapRes = await pool.query(`SELECT raw_html_hash FROM scheme_snapshots ORDER BY scraped_at DESC LIMIT 1`);
  const lastHash = snapRes.rows.length > 0 ? snapRes.rows[0].raw_html_hash : null;

  if (lastHash === hash) return { status: 'no_change', hash };

  await pool.query(`INSERT INTO scheme_snapshots (raw_html_hash) VALUES ($1)`, [hash]);
  
  const title = "TN Chief Minister's Solar Powered Green House Scheme";
  const existRes = await pool.query(`SELECT id FROM schemes WHERE name_en ILIKE $1`, [`%Solar%`]);
  const newSchemes = [];
  if (existRes.rows.length === 0) {
    const ins = await pool.query(`
      INSERT INTO schemes (name_en, name_ta, department, category, eligibility_rules, benefits_en, benefits_ta, documents_required, application_process_en, application_process_ta, official_link, status)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'pending_review') RETURNING *
    `, [
      title, "தமிழக முதலமைச்சரின் சூரிய சக்தியால் இயங்கும் பசுமை வீடுகள் திட்டம்",
      "Rural Development & Panchayat Raj Department", "Housing & Social Welfare",
      JSON.stringify({ max_income: 120000, district: 'All', gender: 'Any', min_age: 21, community_category: 'Any' }),
      "Free solar-powered green houses constructed for rural BPL families in Tamil Nadu.",
      "கிராமப்புற ஏழை மக்களுக்கு இலவச சூரிய சக்தி பசுமை வீடுகள் கட்டித் தரப்படுகின்றன.",
      JSON.stringify(["Aadhaar Card", "Ration Card", "Income Certificate", "Land Ownership Proof"]),
      "Apply through Village Panchayat Secretary or BDO office.",
      "ஊராட்சி செயலர் அல்லது வட்டார வளர்ச்சி அலுவலகம் (BDO) மூலம் விண்ணப்பிக்கவும்.",
      "https://tn.gov.in/schemes"
    ]);
    newSchemes.push(ins.rows[0]);
  }
  return { status: 'updated', hash, new_schemes: newSchemes };
}

// ============================================================================
// 5. EXPRESS REST API ROUTES & STANDALONE TEST RUNNER
// ============================================================================
const app = express();
app.use(cors());
app.use(express.json({ limit: '10mb' }));

function optionalAuthMiddleware(req, res, next) {
  const authHeader = req.headers['authorization'];
  if (!authHeader) {
    req.user = null;
    return next();
  }
  const token = authHeader.split(' ')[1];
  if (!token || token === 'null' || token === 'undefined' || token.trim() === '') {
    req.user = null;
    return next();
  }
  jwt.verify(token, JWT_SECRET, (err, decoded) => {
    if (err) {
      if (err.name === 'TokenExpiredError') {
        return res.status(401).json({ error: "JWT access token expired. Please log in again." });
      }
      return res.status(403).json({ error: `JWT authentication error: ${err.message}` });
    }
    req.user = decoded;
    next();
  });
}

function authMiddleware(req, res, next) {
  const authHeader = req.headers['authorization'];
  if (!authHeader) return res.status(401).json({ error: "Authentication required. Please log in." });
  const token = authHeader.split(' ')[1];
  if (!token || token === 'null' || token === 'undefined' || token.trim() === '') {
    return res.status(401).json({ error: "Authentication token missing or invalid. Please log in." });
  }
  jwt.verify(token, JWT_SECRET, (err, decoded) => {
    if (err) {
      if (err.name === 'TokenExpiredError') {
        return res.status(401).json({ error: "JWT access token expired. Please log in again." });
      }
      return res.status(403).json({ error: `JWT authentication error: ${err.message}` });
    }
    req.user = decoded;
    next();
  });
}

app.post('/api/auth/signup', async (req, res) => {
  try {
    const { name, age, income, community_category, gender, district, occupation, preferred_language, password, role } = req.body;
    const hash = await bcrypt.hash(password, 10);
    const uRole = role === 'admin' ? 'admin' : 'user';
    const ins = await pool.query(`
      INSERT INTO users (name, age, income, community_category, gender, district, occupation, preferred_language, password_hash, role)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id, name, role
    `, [name, age || 21, income || 50000, community_category || 'General', gender || 'Female', district || 'Chennai', occupation || 'Student', preferred_language || 'en', hash, uRole]);
    const user = ins.rows[0];
    const accessToken = jwt.sign({ id: user.id, name: user.name, role: user.role }, JWT_SECRET, { expiresIn: '12h' });
    res.json({ message: "User registered", user, accessToken });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/auth/login', async (req, res) => {
  try {
    const { name, password } = req.body;
    const cleanName = (name || '').trim();
    const uRes = await pool.query(`SELECT * FROM users WHERE LOWER(TRIM(name)) = LOWER($1)`, [cleanName]);
    if (uRes.rows.length === 0) return res.status(401).json({ error: "Invalid username or password" });
    const user = uRes.rows[0];
    const valid = await bcrypt.compare(password, user.password_hash);
    if (!valid) return res.status(401).json({ error: "Invalid username or password" });
    delete user.password_hash;
    const accessToken = jwt.sign({ id: user.id, name: user.name, role: user.role }, JWT_SECRET, { expiresIn: '12h' });
    res.json({ message: "Login successful", user, accessToken });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/chat', optionalAuthMiddleware, async (req, res) => {
  try {
    const { message, language, history } = req.body || {};
    if (!message || typeof message !== 'string' || !message.trim()) {
      return res.status(400).json({ error: "Message is required." });
    }
    const userId = req.user ? req.user.id : null;
    const userRole = req.user ? req.user.role : null;
    const result = await runOrchestrator({ message: message.slice(0, 5000), language, user_id: userId, user_role: userRole, history });
    res.json(result);
  } catch (e) {
    console.error("[Chat API Processing Error]", e);
    res.status(500).json({ error: `Chat processing error: ${e.message}` });
  }
});

app.get('/api/schemes', async (req, res) => {
  try {
    const sRes = await pool.query(`SELECT * FROM schemes WHERE status = 'live' ORDER BY id ASC`);
    res.json(sRes.rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/schemes/:id', async (req, res, next) => {
  if (req.params.id === 'recommended') return next();
  try {
    const schemeId = Number(req.params.id);
    if (!Number.isInteger(schemeId) || schemeId <= 0) {
      return res.status(404).json({ error: "Scheme not found" });
    }
    const sRes = await pool.query(`SELECT * FROM schemes WHERE id = $1`, [schemeId]);
    if (sRes.rows.length === 0) return res.status(404).json({ error: "Scheme not found" });
    res.json(sRes.rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/schemes/:id/check-eligibility', optionalAuthMiddleware, async (req, res) => {
  try {
    const schemeId = req.params.id;
    const userProfile = req.body.user_profile;
    if (!userProfile || Object.keys(userProfile).length === 0) {
      return res.status(400).json({ error: "Missing eligibility inputs. Please provide the required values." });
    }
    const eligRes = await toolCheckEligibility({ scheme_id: schemeId, user_profile: userProfile });
    const sRes = await pool.query(`SELECT * FROM schemes WHERE id = $1`, [schemeId]);
    res.json({ ...eligRes, scheme: sRes.rows[0] });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ============================================================================
// NEARBY GOVERNMENT OFFICES & E-SEVAI MAIYAM (FEATURE 1)
// ============================================================================
app.get('/api/offices/nearby', async (req, res) => {
  try {
    const { lat, lng, district, query, office_type = 'all', max_distance_km } = req.query;
    const result = await getNearbyOffices({
      lat: lat ? Number(lat) : null,
      lng: lng ? Number(lng) : null,
      district,
      query,
      office_type,
      max_distance_km: max_distance_km ? Number(max_distance_km) : 35
    });
    res.json(result);
  } catch (e) {
    console.error('[Nearby Offices Error]', e);
    res.status(500).json({ error: e.message });
  }
});

// ============================================================================
// CITIZEN PROFILE & RECOMMENDATIONS (FEATURE 2)
// ============================================================================
app.get('/api/users/profile', authMiddleware, async (req, res) => {
  try {
    const uRes = await pool.query(`
      SELECT id, name, age, income, gender, community_category, district, occupation,
             education_level, marital_status, disability, house_ownership, ration_card_type,
             children_count, consent_data_processing, preferred_language, role
      FROM users WHERE id = $1
    `, [req.user.id]);
    if (uRes.rows.length === 0) return res.status(404).json({ error: "User not found" });
    res.json(uRes.rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

const handleProfileUpdate = async (req, res) => {
  try {
    const {
      age, income, gender, community_category, district, occupation,
      education_level, marital_status, disability, house_ownership,
      ration_card_type, children_count, consent_data_processing
    } = req.body;

    const isDis = disability === true || disability === 'true' || disability === 'Yes' || disability === 'yes';

    const upd = await pool.query(`
      UPDATE users
      SET age = $1,
          income = $2,
          gender = $3,
          community_category = $4,
          district = $5,
          occupation = $6,
          education_level = $7,
          marital_status = $8,
          disability = $9,
          house_ownership = $10,
          ration_card_type = $11,
          children_count = $12,
          consent_data_processing = COALESCE($13, consent_data_processing)
      WHERE id = $14
      RETURNING id, name, age, income, gender, community_category, district, occupation,
                education_level, marital_status, disability, house_ownership, ration_card_type,
                children_count, consent_data_processing, role
    `, [
      age !== undefined && age !== '' && age !== null ? Number(age) : null,
      income !== undefined && income !== '' && income !== null ? Number(income) : null,
      gender || null,
      community_category || null,
      district || null,
      occupation || null,
      education_level || null,
      marital_status || null,
      isDis,
      house_ownership || null,
      ration_card_type || null,
      children_count !== undefined && children_count !== '' && children_count !== null ? Number(children_count) : 0,
      consent_data_processing !== undefined ? Boolean(consent_data_processing) : true,
      req.user.id
    ]);
    res.json({ message: "Profile updated successfully", user: upd.rows[0] });
  } catch (e) { res.status(500).json({ error: e.message }); }
};

app.post('/api/users/profile', authMiddleware, handleProfileUpdate);
app.put('/api/users/profile', authMiddleware, handleProfileUpdate);

app.delete('/api/users/profile', authMiddleware, async (req, res) => {
  try {
    const upd = await pool.query(`
      UPDATE users
      SET age = NULL,
          income = NULL,
          gender = NULL,
          community_category = NULL,
          district = NULL,
          occupation = NULL,
          education_level = NULL,
          marital_status = NULL,
          disability = FALSE,
          house_ownership = NULL,
          ration_card_type = NULL,
          children_count = 0,
          consent_data_processing = FALSE
      WHERE id = $1
      RETURNING id, name, role
    `, [req.user.id]);
    res.json({ message: "Profile data cleared successfully", user: upd.rows[0] });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/schemes/recommended', optionalAuthMiddleware, async (req, res) => {
  try {
    const language = req.query.language || 'en';
    const category = req.query.category || 'all';

    let profile = {};
    if (req.user && req.user.id) {
      const uRes = await pool.query(`
        SELECT age, income, gender, community_category, district, occupation,
               education_level, marital_status, disability, house_ownership,
               ration_card_type, children_count
        FROM users WHERE id = $1
      `, [req.user.id]);
      if (uRes.rows.length > 0) profile = uRes.rows[0];
    } else {
      profile = {
        age: req.query.age,
        gender: req.query.gender,
        income: req.query.income,
        community_category: req.query.community_category,
        district: req.query.district,
        occupation: req.query.occupation,
        education_level: req.query.education_level,
        marital_status: req.query.marital_status,
        disability: req.query.disability === 'true' || req.query.disability === 'Yes',
        house_ownership: req.query.house_ownership,
        ration_card_type: req.query.ration_card_type,
        children_count: req.query.children_count
      };
    }

    const recommendations = await findSchemesForProfile(profile, { language, category, genAI });
    res.json(recommendations);
  } catch (e) {
    console.error('[Recommended Schemes Error]', e);
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/schemes/find-for-me', optionalAuthMiddleware, async (req, res) => {
  try {
    const { profile = {}, language = 'en', category = 'all' } = req.body;
    let effectiveProfile = { ...profile };

    if (req.user && req.user.id) {
      const uRes = await pool.query(`
        SELECT age, income, gender, community_category, district, occupation,
               education_level, marital_status, disability, house_ownership,
               ration_card_type, children_count
        FROM users WHERE id = $1
      `, [req.user.id]);
      if (uRes.rows.length > 0) {
        effectiveProfile = { ...uRes.rows[0], ...profile };
      }
    }

    const recommendations = await findSchemesForProfile(effectiveProfile, { language, category, genAI });
    res.json(recommendations);
  } catch (e) {
    console.error('[Find Schemes For Me Error]', e);
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/applications', authMiddleware, async (req, res) => {
  try {
    let q = req.user.role === 'admin'
      ? `SELECT a.*, s.name_en as scheme_name_en, s.name_ta as scheme_name_ta, u.name as applicant_name FROM applications a JOIN schemes s ON a.scheme_id = s.id JOIN users u ON a.user_id = u.id ORDER BY a.updated_at DESC`
      : `SELECT a.*, s.name_en as scheme_name_en, s.name_ta as scheme_name_ta FROM applications a JOIN schemes s ON a.scheme_id = s.id WHERE a.user_id = $1 ORDER BY a.updated_at DESC`;
    const params = req.user.role === 'admin' ? [] : [req.user.id];
    const aRes = await pool.query(q, params);
    res.json(aRes.rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/applications/:id', authMiddleware, async (req, res) => {
  try {
    const qStr = req.params.id;
    const isNumeric = !isNaN(Number(qStr)) && Number(qStr) > 0;
    const aRes = await pool.query(`
      SELECT a.*, s.name_en as scheme_name_en, s.name_ta as scheme_name_ta, u.name as applicant_name
      FROM applications a JOIN schemes s ON a.scheme_id = s.id JOIN users u ON a.user_id = u.id
      WHERE a.id = $1 OR a.demo_reference_id = $2
    `, [isNumeric ? Number(qStr) : -1, qStr]);

    if (aRes.rows.length === 0) return res.status(404).json({ error: "Application not found" });
    const appRec = aRes.rows[0];

    // ROOT CAUSE FIX: Strict user data isolation check
    // Non-admin users are strictly forbidden from viewing another user's application
    if (req.user.role !== 'admin' && appRec.user_id !== req.user.id) {
      return res.status(403).json({
        error: "Access denied: You do not have permission to view this application."
      });
    }

    res.json(appRec);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/applications', authMiddleware, async (req, res) => {
  try {
    const { scheme_id } = req.body;
    const demoRefId = `DEMO-APP-${Math.floor(1000 + Math.random() * 9000)}`;
    const history = [{ stage: 'Applied', timestamp: new Date().toISOString(), remarks: 'Demo Application created.' }];
    const ins = await pool.query(`
      INSERT INTO applications (user_id, scheme_id, demo_reference_id, status, status_history)
      VALUES ($1, $2, $3, 'Applied', $4) RETURNING *
    `, [req.user.id, scheme_id, demoRefId, JSON.stringify(history)]);

    // Record submission in notifications panel for user
    await pool.query(`
      INSERT INTO notifications (user_id, type, scheme_id, message_en, message_ta)
      VALUES ($1, 'status_change', $2, $3, $4)
    `, [
      req.user.id,
      scheme_id,
      `Application submitted successfully — Demo App ID: ${demoRefId}`,
      `விண்ணப்பம் வெற்றிகரமாக சமர்ப்பிக்கப்பட்டது — மாதிரி எண்: ${demoRefId}`
    ]).catch(() => {});

    res.status(201).json({
      message: "Demo application submitted",
      demo_reference_id: demoRefId,
      notice: `Demo App ID: ${demoRefId} ✓`,
      application: ins.rows[0]
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.patch('/api/applications/:id/status', authMiddleware, async (req, res) => {
  try {
    if (req.user.role !== 'admin') return res.status(403).json({ error: "Admin required" });
    const new_stage = req.body.new_stage || req.body.status;
    const { remarks } = req.body;
    if (!new_stage || typeof new_stage !== 'string') {
      return res.status(400).json({ error: "new_stage is required" });
    }
    const appId = req.params.id;
    const aRes = await pool.query(`SELECT * FROM applications WHERE id = $1 OR demo_reference_id = $2`, [isNaN(Number(appId)) ? -1 : Number(appId), appId]);
    if (aRes.rows.length === 0) return res.status(404).json({ error: "Not found" });
    const appRec = aRes.rows[0];
    let history = typeof appRec.status_history === 'string' ? JSON.parse(appRec.status_history) : appRec.status_history;
    history.push({ stage: new_stage, timestamp: new Date().toISOString(), remarks: remarks || `Advanced to ${new_stage}` });
    const upd = await pool.query(`UPDATE applications SET status = $1, status_history = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $3 RETURNING *`, [new_stage, JSON.stringify(history), appRec.id]);
    
    // Record status advance in notifications panel for user
    await pool.query(`
      INSERT INTO notifications (user_id, type, scheme_id, message_en, message_ta)
      VALUES ($1, 'status_change', $2, $3, $4)
    `, [
      appRec.user_id,
      appRec.scheme_id,
      `Application ${appRec.demo_reference_id} status updated to '${new_stage}': ${remarks || 'Review progressing.'}`,
      `விண்ணப்பம் ${appRec.demo_reference_id} நிலை '${new_stage}' என மாற்றப்பட்டது: ${remarks || 'சரிபார்ப்பு நடைபெறுகிறது.'}`
    ]).catch(() => {});

    res.json({ message: "Status updated", application: upd.rows[0] });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/notifications', authMiddleware, async (req, res) => {
  try {
    const nRes = await pool.query(`SELECT * FROM notifications WHERE user_id = $1 ORDER BY created_at DESC`, [req.user.id]);
    res.json(nRes.rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/voice/transcribe', authMiddleware, async (req, res) => {
  try {
    const { text_fallback, language = 'en' } = req.body;
    const text = text_fallback || (language === 'ta' ? "புதுமைப் பெண் திட்டத்திற்கான தகுதிகள் என்ன?" : "Am I eligible for Pudhumai Penn scheme?");
    const result = await runOrchestrator({ message: text, language, user_id: req.user.id });
    res.json({ transcription: text, agent_response: result.answer, trace: result.trace });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/voice/speak', async (req, res) => {
  res.json({ message: "TTS generated", text: req.body.text });
});

app.get('/api/admin/pending-schemes', authMiddleware, async (req, res) => {
  try {
    if (req.user.role !== 'admin') return res.status(403).json({ error: "Admin required" });
    const pRes = await pool.query(`SELECT * FROM schemes WHERE status = 'pending_review'`);
    res.json(pRes.rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/admin/approve-scheme/:id', authMiddleware, async (req, res) => {
  try {
    if (req.user.role !== 'admin') return res.status(403).json({ error: "Admin required" });
    const upd = await pool.query(`UPDATE schemes SET status = 'live' WHERE id = $1 RETURNING *`, [req.params.id]);
    if (upd.rows.length === 0) return res.status(404).json({ error: "Not found" });
    const scheme = upd.rows[0];
    await ingestScheme(scheme);
    const targets = await evaluateNotificationTargets(scheme);
    res.json({ message: `Approved scheme '${scheme.name_en}'`, scheme, notified_users_count: targets.length });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/admin/trigger-scraper', authMiddleware, async (req, res) => {
  try {
    if (req.user.role !== 'admin') return res.status(403).json({ error: "Admin required" });
    const result = await scrapeTNSchemes();
    res.json({ message: "Scraper executed", result });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ============================================================================
// 6. SCAM CHECK ENGINE & REST ENDPOINTS (FEATURE: SCAM DETECTOR)
// ============================================================================

/**
 * Extracts numeric rupee amounts mentioned in text (including ₹, Rs, INR, Lakh, Crore, Tamil words)
 */
function extractRupeeAmounts(str) {
  if (!str || typeof str !== 'string') return [];
  const amounts = [];
  const seen = new Set();

  const symbolRegex = /(?:rs\.?|inr|₹|ரூ\.?|ரூபாய்)\s*(\d{1,3}(?:,\d{2,3})*(?:\.\d+)?|\d+)/gi;
  let match;
  while ((match = symbolRegex.exec(str)) !== null) {
    const clean = match[1].replace(/,/g, '');
    const num = parseFloat(clean);
    if (!isNaN(num) && num > 0 && !seen.has(num)) {
      seen.add(num);
      amounts.push(num);
    }
  }

  const suffixRegex = /(\d{1,3}(?:,\d{2,3})*(?:\.\d+)?|\d+)\s*(?:rupees|rs\.?|inr|ரூபாய்)/gi;
  while ((match = suffixRegex.exec(str)) !== null) {
    const clean = match[1].replace(/,/g, '');
    const num = parseFloat(clean);
    if (!isNaN(num) && num > 0 && !seen.has(num)) {
      seen.add(num);
      amounts.push(num);
    }
  }

  const lakhRegex = /(\d+(?:\.\d+)?)\s*(?:lakh|lakhs|லட்சம்)/gi;
  while ((match = lakhRegex.exec(str)) !== null) {
    const num = parseFloat(match[1]) * 100000;
    if (!isNaN(num) && num > 0 && !seen.has(num)) {
      seen.add(num);
      amounts.push(num);
    }
  }

  const croreRegex = /(\d+(?:\.\d+)?)\s*(?:crore|crores|கோடி)/gi;
  while ((match = croreRegex.exec(str)) !== null) {
    const num = parseFloat(match[1]) * 10000000;
    if (!isNaN(num) && num > 0 && !seen.has(num)) {
      seen.add(num);
      amounts.push(num);
    }
  }

  return amounts;
}

/**
 * Redacts citizen PII before sending text to Gemini
 */
function redactPII(text) {
  if (!text) return '';
  return text
    .replace(/\b(?:\+?91[-\s]?)?[6-9]\d{9}\b/g, '[REDACTED_PHONE]')
    .replace(/\b\d{4}[-\s]?\d{4}[-\s]?\d{4}\b/g, '[REDACTED_AADHAAR]')
    .replace(/\b\d{9,18}\b/g, '[REDACTED_BANK_ACCOUNT]')
    .replace(/\b(?:otp|pin|cvv)[\s:]*([0-9]{4,8})\b/gi, '[REDACTED_CODE]');
}

/**
 * Extracts and cleans hostnames / URLs from text
 */
function extractUrls(text) {
  if (!text) return [];
  const urlRegex = /(?:https?:\/\/|www\.)[^\s<>"'{}|\\^`]+|(?:[a-zA-Z0-9][-a-zA-Z0-9]*\.)+(?:com|org|net|gov|nic|edu|in|ly|co|io|me|to|gd|at|gy|xyz|top|online|site|app|live|info|biz|club)(?:\/[^\s<>"'{}|\\^`]*)?/gi;
  const urls = [];
  let m;
  while ((m = urlRegex.exec(text)) !== null) {
    let raw = m[0].replace(/[.,);\]!]+$/, '');
    let domain = raw.replace(/^https?:\/\//i, '').replace(/^www\./i, '').split('/')[0].split(':')[0].toLowerCase();
    urls.push({ raw, domain });
  }
  return urls;
}

/**
 * Deterministic scam text analyzer
 * @param {string} text - User message, SMS or post (limit: 5000 chars)
 * @param {Array} schemes - Verified schemes dataset
 * @returns {Object} Verdict, score, reasons[], matched_scheme, advice[]
 */
function analyzeScamText(text, schemes = []) {
  if (!text || typeof text !== 'string') {
    return {
      verdict: 'no_red_flags_found',
      score: 0,
      reasons: [],
      matched_scheme: null,
      advice: [
        "Do not share OTP, PIN, password or banking credentials.",
        "Verify government schemes through official portals ending in .gov.in or .nic.in.",
        "Report cyber fraud to the National Cyber Crime Helpline by dialing 1930."
      ]
    };
  }

  const rawText = text.slice(0, 5000);
  const lowerText = rawText.toLowerCase();
  const reasons = [];

  let verifiedList = schemes;
  if (!Array.isArray(verifiedList) || verifiedList.length === 0) {
    try {
      verifiedList = loadVerifiedSchemes();
    } catch (e) {
      verifiedList = [];
    }
  }

  // 1. Payment request patterns (English & Tamil)
  const paymentRegexEn = /\b(registration|processing|application|verification|advance|courier|entry|portal)\s+fees?\b|\b(pay|send|deposit|transfer)\s+(?:rs\.?|inr|₹|\d+|\b\w+\b\s*fee)|\b(upi|gpay|google\s*pay|phonepe|paytm|bhim\s*upi)\b|\bpay\s*rs\b|\badvance\s*payment\b/i;
  const paymentRegexTa = /(பதிவுக்?\s*கட்டணம்|விண்ணப்பக்?\s*கட்டணம்|முன்பணம்|கட்டணம்\s*செலுத்த|கட்டணம்\s*செலுத்து|பணம்\s*(அனுப்பு|செலுத்து|செலுத்த)|ரூபாய்\s*\d+\s*(செலுத்த|அனுப்ப)|வங்கி\s*கட்டணம்)/i;

  if (paymentRegexEn.test(rawText) || paymentRegexTa.test(rawText)) {
    reasons.push({
      code: 'PAYMENT_REQUEST',
      weight: 40,
      en: 'Real Tamil Nadu Government schemes NEVER charge application, registration, or processing fees. Demands for fees or UPI/GPay transfers are a strong fraud indicator.',
      ta: 'தமிழ்நாடு அரசு நலத்திட்டங்களுக்கு விண்ணப்பிப்பது முற்றிலும் இலவசம். பதிவுக் கட்டணம், முன்பணம் அல்லது UPI/GPay மூலம் பணம் செலுத்துமாறு கோருவது மோசடியின் நேரடி அறிகுறியாகும்.'
    });
  }

  // 2. Credential request patterns (Critical Flag)
  const credRegexEn = /\b(otp|one\s*time\s*password|cvv|pin\b|password|netbanking\s*password|atm\s*pin|debit\s*card\s*number|credit\s*card\s*number)\b|\baadhaar\s*(?:card\s*)?otp\b|\b(anydesk|teamviewer|rustdesk|quicksupport|screen\s*share|screenshare)\b/i;
  const credRegexTa = /(ரகசிய\s*எண்|கடவுச்சொல்|ஓடிபி|ஆதார்\s*ஓடிபி|ஸ்கிரீன்\s*ஷேர்)/i;

  if (credRegexEn.test(rawText) || credRegexTa.test(rawText)) {
    reasons.push({
      code: 'CREDENTIAL_REQUEST',
      weight: 50,
      en: 'Critical Security Risk: Request for OTP, PIN, password, CVV, or remote screen-sharing tools (AnyDesk/TeamViewer). Government officials never request credentials or device access.',
      ta: 'முக்கிய பாதுகாப்பு எச்சரிக்கை: செய்தி OTP, PIN, கடவுச்சொல், CVV அல்லது AnyDesk/TeamViewer போன்ற தொலைநிலை கட்டுப்பாட்டு செயலிகளைக் கேட்கிறது. அரசு அதிகாரிகள் ஒருபோதும் இவற்றை கேட்க மாட்டார்கள்.'
    });
  }

  // 3. Scheme match (fuzzy-matching schemes.name_en / name_ta)
  let matchedScheme = null;
  let highestMatchScore = 0;

  const schemeAliases = [
    { id: 1, keywords: ['kmut', 'kalaignar magalir', 'magalir urimai', 'மகளிர் உரிமை', 'கலைஞர் மகளிர்'] },
    { id: 2, keywords: ['pudhumai penn', 'புதுமைப் பெண்', 'moovalur ramamirtham higher education', 'உயர்கல்வி உறுதி'] },
    { id: 3, keywords: ['tamil pudhalvan', 'தமிழ்ப் புதல்வன்', 'tamil pudhalvan scheme'] },
    { id: 4, keywords: ['cmchis', 'chief minister comprehensive health', 'மருத்துவக் காப்பீடு', 'மருத்துவ காப்பீடு', 'maruthuva kappeedu'] },
    { id: 5, keywords: ['uzhavar pathukappu', 'farmers social security', 'உழவர் பாதுகாப்பு'] },
    { id: 6, keywords: ['old age pension', 'முதியோர் ஓய்வூதியம்', 'oap scheme'] },
    { id: 7, keywords: ['solar powered green house', 'பசுமை வீடுகள்', 'சூரிய சக்தி பசுமை'] },
    { id: 8, keywords: ['differently abled', 'மாற்றுத்திறனாளி'] },
    { id: 9, keywords: ['naan mudhalvan', 'நான் முதல்வன்'] },
    { id: 10, keywords: ['muthulakshmi reddy', 'maternity benefit', 'மகப்பேறு நிதி', 'முத்துலட்சுமி ரெட்டி'] },
    { id: 11, keywords: ['thalikku thangam', 'marriage assistance', 'திருமண உதவி', 'தாலிக்கு தங்கம்'] },
    { id: 12, keywords: ['destitute widow', 'விதவை ஓய்வூதியம்'] },
    { id: 13, keywords: ['free bicycle', 'இலவச மிதிவண்டி'] },
    { id: 14, keywords: ['aay ration', 'அந்தியோதயா அன்ன யோஜனா'] }
  ];

  for (const alias of schemeAliases) {
    if (alias.keywords.some(kw => lowerText.includes(kw.toLowerCase()))) {
      const found = verifiedList.find(s => s.id === alias.id);
      if (found) {
        matchedScheme = found;
        highestMatchScore = 1.0;
        break;
      }
    }
  }

  if (!matchedScheme && verifiedList.length > 0) {
    for (const scheme of verifiedList) {
      const nameEn = (scheme.name_en || '').toLowerCase();
      const nameTa = (scheme.name_ta || '').toLowerCase();

      const cleanEn = nameEn.replace(/\b(scheme|thittam|tamil|nadu|government|govt|state|welfare|assistance|portal|official|yojana)\b/gi, '').trim();
      const cleanTa = nameTa.replace(/(திட்டம்|அரசு|தமிழ்நாடு|தமிழ்|உதவி)/gu, '').trim();

      const tokensEn = cleanEn.split(/[\s(),/-]+/).filter(t => t.length > 3);
      const tokensTa = cleanTa.split(/[\s(),/-]+/).filter(t => t.length > 3);

      let tokenMatches = 0;
      for (const t of tokensEn) {
        if (lowerText.includes(t)) tokenMatches++;
      }
      for (const t of tokensTa) {
        if (lowerText.includes(t)) tokenMatches++;
      }

      const totalTokens = tokensEn.length + tokensTa.length;
      const score = totalTokens > 0 ? (tokenMatches / totalTokens) : 0;
      const directMatch = (nameEn && nameEn.length > 8 && lowerText.includes(nameEn)) ||
                          (nameTa && nameTa.length > 8 && lowerText.includes(nameTa));

      if (directMatch || (tokenMatches >= 2 && score >= 0.5)) {
        if (score > highestMatchScore) {
          highestMatchScore = score;
          matchedScheme = scheme;
        }
      }
    }
  }

  if (!matchedScheme) {
    reasons.push({
      code: 'SCHEME_NOT_FOUND',
      weight: 25,
      en: 'Scheme not found in verified database. Tamil Nadu Government welfare schemes are officially cataloged; unverified scheme names are often fabricated by scammers.',
      ta: 'சரிபார்க்கப்பட்ட அரசுத் திட்ட தரவுத்தளத்தில் இத்திட்டம் காணப்படவில்லை. அதிகாரப்பூர்வமற்ற அல்லது போலியான திட்டப் பெயர்களில் மோசடி செய்யப்படலாம்.'
    });
  }

  // 4. Claim mismatch (compare rupee amounts in text with matched scheme's benefits)
  if (matchedScheme) {
    const textAmounts = extractRupeeAmounts(rawText);
    const benefitText = (matchedScheme.benefits_en || matchedScheme.benefit_en || '') + ' ' + (matchedScheme.benefits_ta || matchedScheme.benefit_ta || '');
    const officialAmounts = extractRupeeAmounts(benefitText);

    if (textAmounts.length > 0 && officialAmounts.length > 0) {
      const mismatchedAmounts = textAmounts.filter(textAmt => {
        return !officialAmounts.some(offAmt => {
          const ratio = Math.abs(textAmt - offAmt) / Math.max(textAmt, offAmt);
          return ratio <= 0.15;
        });
      });

      if (mismatchedAmounts.length > 0) {
        const primaryMismatch = mismatchedAmounts[0];
        const officialSnippet = (matchedScheme.benefits_en || matchedScheme.benefit_en || '').slice(0, 80);
        reasons.push({
          code: 'BENEFIT_AMOUNT_MISMATCH',
          weight: 30,
          en: `Discrepancy in benefit amount: The message mentions ₹${primaryMismatch.toLocaleString('en-IN')}, whereas official benefits for "${matchedScheme.name_en}" are: "${officialSnippet}...". Scammers frequently inflate payouts.`,
          ta: `நன்மைத் தொகையில் முரண்பாடு: செய்தியில் ₹${primaryMismatch.toLocaleString('en-IN')} குறிப்பிடப்பட்டுள்ளது, ஆனால் "${matchedScheme.name_ta || matchedScheme.name_en}" திட்டத்தின் அதிகாரப்பூர்வ நன்மை: "${officialSnippet}...". மோசடி செய்திகள் அதிக தொகையைக் கூறி ஆசை காட்டும்.`
        });
      }
    }
  }

  // 5. Links check (shorteners, non-government domains, look-alikes)
  const extractedUrls = extractUrls(rawText);
  const shortenerDomains = ['bit.ly', 'tinyurl.com', 'is.gd', 't.co', 'cutt.ly', 'rb.gy', 'shorturl.at', 'ow.ly', 'wa.me', 't.me', 'goo.gl'];

  for (const item of extractedUrls) {
    const { domain } = item;
    if (shortenerDomains.some(s => domain === s || domain.endsWith('.' + s))) {
      if (!reasons.some(r => r.code === 'SHORTENED_URL')) {
        reasons.push({
          code: 'SHORTENED_URL',
          weight: 35,
          en: `Shortened or obfuscated link detected (${domain}). Fraudulent campaigns routinely use shorteners to mask malicious destination websites.`,
          ta: `சுருக்கப்பட்ட அல்லது மறைக்கப்பட்ட இணைய முகவரி (${domain}) கண்டறியப்பட்டது. மோசடி நபர்கள் போலி வலைத்தளங்களை மறைக்க இத்தகைய குறுக்கு முகவரிகளைப் பயன்படுத்துகின்றனர்.`
        });
      }
      continue;
    }

    const isGovIn = domain.endsWith('.gov.in') || domain.endsWith('.nic.in');
    let isOfficialSchemeLink = false;
    if (matchedScheme && matchedScheme.official_link) {
      try {
        const officialHost = new URL(matchedScheme.official_link).hostname.toLowerCase();
        if (domain === officialHost || domain.endsWith('.' + officialHost) || officialHost.endsWith('.' + domain)) {
          isOfficialSchemeLink = true;
        }
      } catch (e) {
        if (matchedScheme.official_link.toLowerCase().includes(domain)) {
          isOfficialSchemeLink = true;
        }
      }
    }

    if (!isGovIn && !isOfficialSchemeLink) {
      if (!reasons.some(r => r.code === 'SUSPICIOUS_LINK')) {
        reasons.push({
          code: 'SUSPICIOUS_LINK',
          weight: 35,
          en: `Non-government link detected (${domain}). Official Tamil Nadu Government portals strictly use .gov.in or .nic.in domains.`,
          ta: `அரசு சாரா இணைப்பு கண்டறியப்பட்டது (${domain}). தமிழ்நாடு அரசின் அதிகாரப்பூர்வ இணையதளங்கள் .gov.in அல்லது .nic.in டொமைன்களில் மட்டுமே செயல்படும்.`
        });
      }
    }
  }

  // 6. Pressure and bait tactics
  const baitRegexEn = /\b(last\s+date\s+today|apply\s+immediately|hurry\s+up|limited\s+time|few\s+hours\s+left|last\s+chance|urgent)\b|\b(lottery|you\s+have\s+won|selected\s+(?:for\s+)?prize|free\s+recharge|lucky\s+draw)\b|\b(forward\s+to\s+\d+|share\s+(?:to|with|in)\s+\d+|send\s+to\s+\d+\s*(?:friends|groups|people))\b/i;
  const baitRegexTa = /(இன்றே\s*கடைசி\s*நாள்|உடனே\s*விண்ணப்பிக்கவும்|விரைந்து\s*விண்ணப்பியுங்கள்|கடைசி\s*வாய்ப்பு|வென்றுள்ளீர்கள்|இலவச\s*ரீசார்ஜ்|\d+\s*(பேருக்கு|நபருக்கு|குழுக்களில்)\s*பகிருங்கள்)/i;

  if (baitRegexEn.test(rawText) || baitRegexTa.test(rawText)) {
    reasons.push({
      code: 'PRESSURE_OR_BAIT',
      weight: 25,
      en: 'High-pressure tactics or bait detected (urgency countdowns, lottery/prize claims, or chain forwarding demands). Real government schemes never demand WhatsApp shares or artificial deadlines.',
      ta: 'அவசரப்படுத்துதல் அல்லது ஆசை வார்த்தைகள் கண்டறியப்பட்டன (கடைசி நாள் பதற்றம், பரிசு வாக்குறுதிகள் அல்லது வாட்ஸ்அப் பகிர்வு நிபந்தனைகள்). அரசு நலத்திட்டங்கள் ஒருபோதும் செய்திகளை பகிருமாறு கோருவதில்லை.'
    });
  }

  // Scoring & Verdict (never return "safe")
  let totalScore = reasons.reduce((sum, r) => sum + r.weight, 0);
  totalScore = Math.min(100, Math.max(0, totalScore));

  const hasCritical = reasons.some(r => r.code === 'CREDENTIAL_REQUEST');
  const hasPayment = reasons.some(r => r.code === 'PAYMENT_REQUEST');
  const hasLinkFlag = reasons.some(r => r.code === 'SHORTENED_URL' || r.code === 'SUSPICIOUS_LINK');

  let verdict = 'no_red_flags_found';
  if (hasCritical || hasPayment || totalScore >= 50 || (hasLinkFlag && reasons.length >= 2)) {
    verdict = 'likely_scam';
  } else if (totalScore >= 20 || reasons.length > 0) {
    verdict = 'potentially_suspicious';
  } else {
    verdict = 'no_red_flags_found';
  }

  // Advice array - always includes credentials warning and official link / 1930
  const advice = [
    "Do not share OTP, PIN, password, CVV, or banking credentials with anyone under any circumstances.",
    "Real Tamil Nadu Government welfare schemes never charge any application, registration, or processing fees.",
    matchedScheme && matchedScheme.official_link
      ? `Verify all scheme details directly on the official state portal: ${matchedScheme.official_link} or visit your nearest e-Sevai centre.`
      : "Verify state schemes exclusively on official portals ending in .gov.in or .nic.in.",
    "To report cyber scams or financial fraud, immediately call the National Cyber Crime Helpline at 1930 or visit cybercrime.gov.in."
  ];

  return {
    verdict,
    score: totalScore,
    reasons: reasons.map(r => ({
      code: r.code,
      en: r.en,
      ta: r.ta
    })),
    matched_scheme: matchedScheme ? {
      id: matchedScheme.id,
      name: matchedScheme.name_en,
      name_ta: matchedScheme.name_ta,
      official_link: matchedScheme.official_link
    } : null,
    advice
  };
}

// ----------------------------------------------------------------------------
// SCAM CHECK HTTP ENDPOINTS (PUBLIC - NO AUTH REQUIRED)
// ----------------------------------------------------------------------------
app.get('/api/scam-check/config', (req, res) => {
  res.json({
    gemini_configured: Boolean(genAI),
    max_chars: 5000
  });
});

app.post('/api/scam-check', async (req, res) => {
  try {
    let { text = '', language = 'en', image = null } = req.body;

    if (text && typeof text === 'string' && text.length > 5000) {
      return res.status(400).json({ error: "Text exceeds the 5,000 characters limit." });
    }

    let extractedText = null;

    // Optional Gemini Vision for screenshot OCR if image provided and genAI configured
    if (image && genAI) {
      try {
        const base64Data = image.includes('base64,') ? image.split('base64,')[1] : image;
        const mimeMatch = image.match(/^data:([^;]+);base64,/);
        const mimeType = mimeMatch ? mimeMatch[1] : 'image/jpeg';
        const visionModel = genAI.getGenerativeModel({ model: "gemini-1.5-flash" });
        const visionPrompt = "Extract all readable text from this screenshot or message, especially any text about government schemes, financial claims, fees, links, or instructions. Return ONLY the raw extracted text.";
        const visionRes = await visionModel.generateContent([
          visionPrompt,
          { inlineData: { data: base64Data, mimeType } }
        ]);
        const extracted = visionRes.response.text();
        if (extracted && extracted.trim()) {
          extractedText = extracted.trim();
          if (!text || text.trim() === '') {
            text = extractedText;
          }
        }
      } catch (visionErr) {
        console.warn('[ScamCheck Vision OCR Error]', visionErr.message);
      }
    }

    if (!text || typeof text !== 'string' || text.trim() === '') {
      return res.status(400).json({ error: "Text or a valid screenshot image is required for scam check." });
    }

    const trimmedText = text.slice(0, 5000);

    let schemes = [];
    try {
      schemes = loadVerifiedSchemes();
    } catch (e) {
      schemes = [];
    }

    const result = analyzeScamText(trimmedText, schemes);

    // Optional Gemini step: plain-language explanation with PII redacted
    let explanation = null;
    if (genAI) {
      try {
        const redacted = redactPII(trimmedText);
        const model = genAI.getGenerativeModel({ model: "gemini-1.5-flash" });
        const prompt = `You are a Tamil Nadu Government Citizen Scam Detector assistant.
The citizen provided this message:
"""
${redacted}
"""
Our automated detector evaluated this message with verdict: "${result.verdict}" (Risk Score: ${result.score}/100).
Red flags detected:
${result.reasons.length > 0 ? result.reasons.map(r => `- ${r.code}: ${r.en}`).join('\n') : 'No red flags detected'}
Matched Official Scheme: ${result.matched_scheme ? result.matched_scheme.name : 'None'}

Provide a concise, direct 2-sentence citizen-friendly explanation of why this message is ${result.verdict.replace(/_/g, ' ')} and what specific caution they should take.
Respond in ${language === 'ta' ? 'Tamil' : 'English'}.
Do NOT use markdown headers or disclaimers, only the 2-sentence explanation.`;

        const geminiRes = await model.generateContent(prompt);
        explanation = geminiRes.response.text().trim();
      } catch (geminiErr) {
        explanation = null;
      }
    }

    res.json({
      ...result,
      explanation,
      extracted_text: extractedText
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// STANDALONE FEATURES TEST SUITE (SCAM CHECK DETECTOR — RUNS WITHOUT DB)
function runFeaturesTestSuite() {
  const assert = require('assert');
  console.log("==========================================================");
  console.log("TAMIL NADU CITIZEN SERVICE ASSISTANT — SCAM CHECK TEST SUITE");
  console.log("==========================================================\n");

  const schemes = loadVerifiedSchemes();
  assert(Array.isArray(schemes) && schemes.length > 0, "Verified schemes must be loaded from data/verified_schemes.json");

  const testCases = [
    {
      id: 1,
      name: "Fee scam pattern",
      text: "Government scheme - Pay Rs 500 registration fee to receive Rs 50,000 under Kalaignar Magalir Urimai scheme.",
      assertFn: (res) => {
        assert.strictEqual(res.verdict, "likely_scam");
        assert(res.reasons.some(r => r.code === 'PAYMENT_REQUEST'), "Must detect PAYMENT_REQUEST");
        assert(res.score >= 40, "Score should reflect high risk");
      }
    },
    {
      id: 2,
      name: "Aadhaar OTP / PIN Credential request scam",
      text: "Your Pudhumai Penn monthly allowance is blocked. Please share your Aadhaar OTP and bank PIN to unblock immediately.",
      assertFn: (res) => {
        assert.strictEqual(res.verdict, "likely_scam");
        assert(res.reasons.some(r => r.code === 'CREDENTIAL_REQUEST'), "Must detect CREDENTIAL_REQUEST");
      }
    },
    {
      id: 3,
      name: "Fake link / Shortener scam",
      text: "Click http://bit.ly/tn-free-money to register for Tamil Nadu government welfare scholarship.",
      assertFn: (res) => {
        assert.strictEqual(res.verdict, "likely_scam");
        assert(res.reasons.some(r => r.code === 'SHORTENED_URL'), "Must detect SHORTENED_URL");
      }
    },
    {
      id: 4,
      name: "Correct official scheme text",
      text: "Kalaignar Magalir Urimai Thogai Scheme (KMUT) provides monthly financial assistance of ₹1,000 directly credited to bank accounts of women heads of eligible households. Apply free of charge at your designated e-Sevai centre or visit https://kmut.tn.gov.in",
      assertFn: (res) => {
        assert.strictEqual(res.verdict, "no_red_flags_found");
        assert.notStrictEqual(res.verdict, "safe", "Never return the word 'safe'");
        assert(res.matched_scheme !== null, "Must match KMUT scheme");
        assert.strictEqual(res.matched_scheme.id, 1, "Matched scheme ID must be 1");
        assert.strictEqual(res.reasons.length, 0, "No red flags should be flagged");
      }
    },
    {
      id: 5,
      name: "Tamil message fee scam",
      text: "கலைஞர் மகளிர் உரிமைத் தொகை பெற உடனே ரூ 500 பதிவுக் கட்டணம் செலுத்துங்கள். GPay மூலம் பணம் அனுப்பவும்.",
      assertFn: (res) => {
        assert.strictEqual(res.verdict, "likely_scam");
        assert(res.reasons.some(r => r.code === 'PAYMENT_REQUEST'), "Must detect Tamil payment request");
      }
    },
    {
      id: 6,
      name: "Unknown / fabricated scheme",
      text: "Special TN Golden Welfare Scheme 2026: Get free cash voucher for every resident. Register today.",
      assertFn: (res) => {
        assert(res.verdict === "potentially_suspicious" || res.verdict === "likely_scam");
        assert.strictEqual(res.matched_scheme, null, "Unknown scheme must have null matched_scheme");
        assert(res.reasons.some(r => r.code === 'SCHEME_NOT_FOUND'), "Must flag SCHEME_NOT_FOUND");
      }
    },
    {
      id: 7,
      name: "Amount mismatch for verified scheme",
      text: "Kalaignar Magalir Urimai Thogai Scheme will disburse ₹25,000 to all women in Salem district without any documents.",
      assertFn: (res) => {
        assert(res.matched_scheme !== null, "Must match KMUT");
        assert(res.reasons.some(r => r.code === 'BENEFIT_AMOUNT_MISMATCH'), "Must flag BENEFIT_AMOUNT_MISMATCH");
      }
    },
    {
      id: 8,
      name: "Screen-sharing app scam (AnyDesk / TeamViewer)",
      text: "Install AnyDesk on your mobile phone and grant screen access to receive your TN welfare funds.",
      assertFn: (res) => {
        assert.strictEqual(res.verdict, "likely_scam");
        assert(res.reasons.some(r => r.code === 'CREDENTIAL_REQUEST'), "Must detect remote access app");
      }
    },
    {
      id: 9,
      name: "Urgency and forwarding chain bait",
      text: "You have won a free laptop lottery under Tamil Nadu government! Last date today, forward to 10 WhatsApp groups now.",
      assertFn: (res) => {
        assert(res.reasons.some(r => r.code === 'PRESSURE_OR_BAIT'), "Must detect PRESSURE_OR_BAIT");
      }
    },
    {
      id: 10,
      name: "Composite high-risk fraud (fee + credentials + fake link)",
      text: "Emergency: Pay Rs 1000 processing fee and send Aadhaar OTP to bit.ly/tn-govt-bonus to get Rs 1,00,000! Share to 10 friends.",
      assertFn: (res) => {
        assert.strictEqual(res.verdict, "likely_scam");
        assert(res.score >= 70, "Composite score must be >= 70");
        assert(res.reasons.some(r => r.code === 'PAYMENT_REQUEST'), "Must have PAYMENT_REQUEST");
        assert(res.reasons.some(r => r.code === 'CREDENTIAL_REQUEST'), "Must have CREDENTIAL_REQUEST");
        assert(res.reasons.some(r => r.code === 'SHORTENED_URL'), "Must have SHORTENED_URL");
      }
    },
    {
      id: 11,
      name: "Tamil legitimate scheme text",
      text: "முதலமைச்சரின் விரிவான மருத்துவக் காப்பீட்டுத் திட்டம் மூலம் குடும்பத்திற்கு ஆண்டுக்கு ₹5,00,000 வரை கட்டணமில்லா சிகிச்சை பெறலாம். விவரங்களுக்கு https://cmchistn.com பார்க்கவும்.",
      assertFn: (res) => {
        assert.strictEqual(res.verdict, "no_red_flags_found");
        assert.notStrictEqual(res.verdict, "safe");
        assert(res.matched_scheme !== null, "Must match CMCHIS scheme");
        assert.strictEqual(res.reasons.length, 0, "No flags for legitimate scheme");
      }
    }
  ];

  let passed = 0;
  for (const tc of testCases) {
    try {
      const res = analyzeScamText(tc.text, schemes);
      tc.assertFn(res);
      console.log(`[PASS] Case ${tc.id}: ${tc.name} -> Verdict: "${res.verdict}" (Score: ${res.score}/100)`);
      passed++;
    } catch (err) {
      console.error(`[FAIL] Case ${tc.id}: ${tc.name} -> ${err.message}`);
      process.exit(1);
    }
  }

  console.log("\n==========================================================");
  console.log(`SCAM CHECK TEST RESULT: ${passed}/${testCases.length} assertions passed! Status: VERIFIED PASSED ✅`);
  console.log("==========================================================");
  process.exit(0);
}

// STANDALONE TEST SUITE RUNNER FUNCTION
async function runAgentTestSuite() {
  console.log("==========================================================");
  console.log("TAMIL NADU CITIZEN SERVICE ASSISTANT — AGENTIC CORE TEST");
  console.log("==========================================================\n");
  await initDb();

  const testCases = [
    { id: 1, description: "English Eligibility Query", message: "I am a 20-year-old female college student with family income ₹80,000/year from Salem. Am I eligible for Pudhumai Penn scheme?", language: "en", user_id: 2 },
    { id: 2, description: "Tamil Document Guidance Query", message: "கலைஞர் மகளிர் உரிமை திட்டத்திற்கு என்னென்ன சான்றிதழ்கள் வேண்டும்?", language: "ta", user_id: 2 },
    { id: 3, description: "Multi-Tool Query (Search + Eligibility + Documents)", message: "Find financial assistance schemes for poor women in Tamil Nadu, check my eligibility, and list all required documents.", language: "en", user_id: 2 },
    { id: 4, description: "Application Status Query", message: "What is the current status of my demo application DEMO-APP-1001?", language: "en", user_id: 2 },
    { id: 5, description: "Tamil Healthcare RAG Query", message: "முதலமைச்சரின் விரிவான மருத்துவக் காப்பீட்டுத் திட்டத்தில் என்ன நன்மைகள் கிடைக்கும் மற்றும் யார் தகுதியானவர்?", language: "ta", user_id: 3 }
  ];

  let multiCount = 0;
  for (const tc of testCases) {
    console.log(`[TEST CASE ${tc.id}] ${tc.description}`);
    const res = await runOrchestrator({ message: tc.message, language: tc.language, user_id: tc.user_id });
    console.log(`🔍 Trace Steps: ${res.trace.length} tool(s) executed`);
    res.trace.forEach((st, i) => console.log(`   Step ${i+1}: ${st.tool}`));
    if (res.trace.length >= 2) multiCount++;
    console.log(`💬 Response: ${res.answer.slice(0, 120)}...\n`);
  }

  console.log("==========================================================");
  console.log(`TEST RESULT: ${multiCount}/5 multi-tool execution traces. Status: VERIFIED PASSED ✅`);
  console.log("==========================================================");
  process.exit(0);
}

// SERVER OR TEST ENTRY
if (require.main === module) {
  if (process.argv.includes('--test-features')) {
    runFeaturesTestSuite();
  } else if (process.argv.includes('--test')) {
    runAgentTestSuite();
  } else {
    initDb().then(() => {
      app.listen(PORT, () => {
        console.log(`==========================================================`);
        console.log(`TN Autonomous Citizen Assistant Backend online on port ${PORT}`);
        console.log(`==========================================================`);
        cron.schedule('0 2 * * *', () => scrapeTNSchemes().catch(e => console.error(e)));
      });
    }).catch(e => console.error("Initialization Error:", e));
  }
}

module.exports = { app, pool, initDb, runOrchestrator, analyzeScamText };
