/**
 * PDF SaaS Complete - Backend Server
 * Features: Firebase Auth, Adobe PDF Services API, Usage Tracking
 */

const express = require('express');
const cors = require('cors');
const multer = require('multer');
const axios = require('axios');
const FormData = require('form-data');
const admin = require('firebase-admin');
const path = require('path');
const fs = require('fs');

// ==================== CONFIGURATION ====================
const PORT = process.env.PORT || 3000;
const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10MB
const FREE_USAGE_LIMIT = 5;

// Adobe PDF Services API Credentials
const ADOBE_CLIENT_ID = process.env.ADOBE_CLIENT_ID || "b4eab6e9ff0d4a949e18cf6b6eee234";
const ADOBE_CLIENT_SECRET = process.env.ADOBE_CLIENT_SECRET || "";

// ==================== FIREBASE ADMIN INITIALIZATION ====================
let db = null;
let firebaseInitialized = false;

try {
  if (process.env.FIREBASE_PRIVATE_KEY) {
    const serviceAccount = {
      "type": "service_account",
      "project_id": process.env.FIREBASE_PROJECT_ID || "pdf-e63f5",
      "private_key_id": process.env.FIREBASE_PRIVATE_KEY_ID || "",
      "private_key": process.env.FIREBASE_PRIVATE_KEY.replace(/\\n/g, '\n'),
      "client_email": process.env.FIREBASE_CLIENT_EMAIL || "",
      "client_id": process.env.FIREBASE_CLIENT_ID || "",
      "auth_uri": "https://accounts.google.com/o/oauth2/auth",
      "token_uri": "https://oauth2.googleapis.com/token",
      "auth_provider_x509_cert_url": "https://www.googleapis.com/oauth2/v1/certs",
      "client_x509_cert_url": process.env.FIREBASE_CLIENT_CERT_URL || ""
    };

    admin.initializeApp({
      credential: admin.credential.cert(serviceAccount),
      databaseURL: `https://${process.env.FIREBASE_PROJECT_ID || "pdf-e63f5"}.firebaseio.com`
    });
    
    db = admin.firestore();
    firebaseInitialized = true;
    console.log('Firebase Admin initialized successfully');
  } else {
    console.log('Firebase credentials not found - running in mock mode');
  }
} catch (error) {
  console.log('Firebase init warning:', error.message);
  console.log('Running in mock mode for development');
}

// ==================== EXPRESS APP SETUP ====================
const app = express();

// Middleware
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// Create uploads directory if not exists
const uploadsDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadsDir)) {
  fs.mkdirSync(uploadsDir, { recursive: true });
}

// ==================== MULTER CONFIGURATION ====================
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, uploadsDir);
  },
  filename: (req, file, cb) => {
    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
    cb(null, 'pdf-' + uniqueSuffix + '.pdf');
  }
});

const fileFilter = (req, file, cb) => {
  if (file.mimetype === 'application/pdf' || file.originalname.endsWith('.pdf')) {
    cb(null, true);
  } else {
    cb(new Error('Only PDF files are allowed'), false);
  }
};

const upload = multer({
  storage: storage,
  limits: { fileSize: MAX_FILE_SIZE },
  fileFilter: fileFilter
});

// ==================== ADOBE API FUNCTIONS ====================

async function getAdobeAccessToken() {
  try {
    const params = new URLSearchParams();
    params.append('grant_type', 'client_credentials');
    params.append('client_id', ADOBE_CLIENT_ID);
    params.append('client_secret', ADOBE_CLIENT_SECRET);
    params.append('scope', 'openid,AdobeID,DCAPI');

    const response = await axios.post(
      'https://ims-na1.adobelogin.com/ims/token',
      params.toString(),
      {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        timeout: 10000
      }
    );

    return response.data.access_token;
  } catch (error) {
    console.error('Adobe Token Error:', error.response?.data || error.message);
    throw new Error('Failed to authenticate with Adobe API');
  }
}

async function getAssetUploadUri(accessToken) {
  try {
    const response = await axios.post(
      'https://pdf-services.adobe.io/assets',
      { mediaType: 'application/pdf' },
      {
        headers: {
          'Authorization': `Bearer ${accessToken}`,
          'x-api-key': ADOBE_CLIENT_ID,
          'Content-Type': 'application/json'
        },
        timeout: 10000
      }
    );

    return response.data;
  } catch (error) {
    console.error('Asset Upload URI Error:', error.response?.data || error.message);
    throw new Error('Failed to get asset upload URI');
  }
}

async function uploadFileToAdobe(uploadUri, filePath) {
  try {
    const fileData = fs.readFileSync(filePath);
    
    await axios.put(uploadUri, fileData, {
      headers: { 'Content-Type': 'application/pdf' },
      timeout: 30000
    });

    return true;
  } catch (error) {
    console.error('File Upload Error:', error.message);
    throw new Error('Failed to upload file to Adobe');
  }
}

async function compressPDF(accessToken, assetID) {
  try {
    const response = await axios.post(
      'https://pdf-services.adobe.io/operation/compresspdf',
      {
        assetID: assetID,
        targetFileSize: 5
      },
      {
        headers: {
          'Authorization': `Bearer ${accessToken}`,
          'x-api-key': ADOBE_CLIENT_ID,
          'Content-Type': 'application/json'
        },
        timeout: 10000
      }
    );

    return response.headers.location;
  } catch (error) {
    console.error('Compress PDF Error:', error.response?.data || error.message);
    throw new Error('Failed to start PDF compression');
  }
}

async function extractTextFromPDF(accessToken, assetID) {
  try {
    const response = await axios.post(
      'https://pdf-services.adobe.io/operation/extractpdf',
      {
        assetID: assetID,
        elementsToExtract: ['text']
      },
      {
        headers: {
          'Authorization': `Bearer ${accessToken}`,
          'x-api-key': ADOBE_CLIENT_ID,
          'Content-Type': 'application/json'
        },
        timeout: 10000
      }
    );

    return response.headers.location;
  } catch (error) {
    console.error('Extract Text Error:', error.response?.data || error.message);
    throw new Error('Failed to start text extraction');
  }
}

async function pollJobStatus(accessToken, pollUrl, maxAttempts = 30) {
  for (let i = 0; i < maxAttempts; i++) {
    try {
      const response = await axios.get(pollUrl, {
        headers: {
          'Authorization': `Bearer ${accessToken}`,
          'x-api-key': ADOBE_CLIENT_ID
        },
        timeout: 10000
      });

      const status = response.data.status;

      if (status === 'done') {
        return response.data;
      } else if (status === 'failed') {
        throw new Error('PDF processing failed: ' + (response.data.error?.message || 'Unknown error'));
      }

      await new Promise(resolve => setTimeout(resolve, 2000));
    } catch (error) {
      if (error.message.includes('PDF processing failed')) {
        throw error;
      }
      console.log(`Poll attempt ${i + 1} failed, retrying...`);
      await new Promise(resolve => setTimeout(resolve, 2000));
    }
  }

  throw new Error('PDF processing timed out');
}

async function downloadProcessedFile(downloadUri, outputPath) {
  try {
    const response = await axios.get(downloadUri, {
      responseType: 'stream',
      timeout: 60000
    });

    const writer = fs.createWriteStream(outputPath);
    response.data.pipe(writer);

    return new Promise((resolve, reject) => {
      writer.on('finish', resolve);
      writer.on('error', reject);
    });
  } catch (error) {
    console.error('Download Error:', error.message);
    throw new Error('Failed to download processed file');
  }
}

// ==================== FIREBASE USER FUNCTIONS ====================

async function verifyToken(idToken) {
  try {
    if (!firebaseInitialized) {
      return { uid: 'mock-user-' + Date.now(), email: 'mock@example.com', name: 'Mock User' };
    }
    const decodedToken = await admin.auth().verifyIdToken(idToken);
    return decodedToken;
  } catch (error) {
    console.error('Token Verification Error:', error.message);
    throw new Error('Invalid authentication token');
  }
}

async function getOrCreateUser(uid, userData) {
  try {
    if (!db) {
      return { uid, name: userData.name, email: userData.email, usageCount: 0 };
    }

    const userRef = db.collection('users').doc(uid);
    const userDoc = await userRef.get();

    if (userDoc.exists) {
      return userDoc.data();
    } else {
      const newUser = {
        uid: uid,
        name: userData.name || '',
        email: userData.email || '',
        usageCount: 0,
        createdAt: admin.firestore.FieldValue.serverTimestamp()
      };
      await userRef.set(newUser);
      return newUser;
    }
  } catch (error) {
    console.error('Get/Create User Error:', error.message);
    throw new Error('Failed to get user data');
  }
}

async function incrementUsageCount(uid) {
  try {
    if (!db) {
      return { usageCount: 1 };
    }

    const userRef = db.collection('users').doc(uid);
    await userRef.update({
      usageCount: admin.firestore.FieldValue.increment(1),
      lastUsedAt: admin.firestore.FieldValue.serverTimestamp()
    });

    const updatedDoc = await userRef.get();
    return updatedDoc.data();
  } catch (error) {
    console.error('Increment Usage Error:', error.message);
    throw new Error('Failed to update usage count');
  }
}

async function getUserData(uid) {
  try {
    if (!db) {
      return { uid, name: 'Mock User', email: 'mock@example.com', usageCount: 0 };
    }

    const userRef = db.collection('users').doc(uid);
    const userDoc = await userRef.get();

    if (userDoc.exists) {
      return userDoc.data();
    }
    return null;
  } catch (error) {
    console.error('Get User Data Error:', error.message);
    throw new Error('Failed to get user data');
  }
}

async function checkUsageLimit(uid) {
  try {
    const userData = await getUserData(uid);
    if (!userData) return { allowed: true, usageCount: 0 };
    
    const usageCount = userData.usageCount || 0;
    const allowed = usageCount < FREE_USAGE_LIMIT;
    
    return { allowed, usageCount, limit: FREE_USAGE_LIMIT };
  } catch (error) {
    console.error('Check Usage Limit Error:', error.message);
    return { allowed: true, usageCount: 0 };
  }
}

// ==================== API ROUTES ====================

app.get('/api/health', (req, res) => {
  res.json({ 
    status: 'OK', 
    timestamp: new Date().toISOString(),
    firebase: firebaseInitialized 
  });
});

app.get('/api/user/profile', async (req, res) => {
  try {
    const idToken = req.headers.authorization?.split('Bearer ')[1];
    if (!idToken) {
      return res.status(401).json({ error: 'No authorization token provided' });
    }

    const decodedToken = await verifyToken(idToken);
    const userData = await getUserData(decodedToken.uid);

    if (!userData) {
      return res.status(404).json({ error: 'User not found' });
    }

    res.json({
      success: true,
      user: {
        uid: userData.uid,
        name: userData.name,
        email: userData.email,
        usageCount: userData.usageCount || 0,
        remainingUses: Math.max(0, FREE_USAGE_LIMIT - (userData.usageCount || 0))
      }
    });
  } catch (error) {
    console.error('Profile Error:', error.message);
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/user/check-limit', async (req, res) => {
  try {
    const idToken = req.headers.authorization?.split('Bearer ')[1];
    if (!idToken) {
      return res.status(401).json({ error: 'No authorization token' });
    }

    const decodedToken = await verifyToken(idToken);
    const limitCheck = await checkUsageLimit(decodedToken.uid);

    res.json({
      success: true,
      ...limitCheck
    });
  } catch (error) {
    console.error('Check Limit Error:', error.message);
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/process-pdf', upload.single('pdf'), async (req, res) => {
  let filePath = null;
  let outputPath = null;

  try {
    if (!req.file) {
      return res.status(400).json({ error: 'No PDF file uploaded' });
    }

    filePath = req.file.path;
    const operation = req.body.operation || 'compress';

    console.log(`Processing PDF - Operation: ${operation}`);

    // Step 1: Get Adobe Access Token
    const accessToken = await getAdobeAccessToken();
    console.log('Adobe token obtained');

    // Step 2: Get Asset Upload URI
    const assetData = await getAssetUploadUri(accessToken);
    console.log('Asset upload URI obtained');

    // Step 3: Upload file to Adobe
    await uploadFileToAdobe(assetData.uploadUri, filePath);
    console.log('File uploaded to Adobe');

    // Step 4: Process PDF based on operation
    let pollUrl;
    if (operation === 'extract-text') {
      pollUrl = await extractTextFromPDF(accessToken, assetData.assetID);
    } else {
      pollUrl = await compressPDF(accessToken, assetData.assetID);
    }
    console.log('Processing started');

    // Step 5: Poll for completion
    const jobResult = await pollJobStatus(accessToken, pollUrl);
    console.log('Processing completed');

    // Step 6: Prepare response
    let result = {
      success: true,
      operation: operation,
      tempFileId: null
    };

    if (operation === 'extract-text' && jobResult.content) {
      result.extractedData = jobResult.content;
      result.downloadUrl = null;
    } else if (jobResult.asset?.downloadUri) {
      const outputFileName = 'processed-' + Date.now() + '.pdf';
      outputPath = path.join(uploadsDir, outputFileName);
      await downloadProcessedFile(jobResult.asset.downloadUri, outputPath);
      
      result.tempFileId = outputFileName;
      result.fileName = req.file.originalname;
      result.originalSize = req.file.size;
    }

    // Clean up uploaded file
    if (filePath && fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }

    res.json(result);

  } catch (error) {
    console.error('Process PDF Error:', error.message);
    
    if (filePath && fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }

    res.status(500).json({
      error: 'PDF processing failed',
      message: error.message
    });
  }
});

app.post('/api/download-increment', async (req, res) => {
  try {
    const idToken = req.headers.authorization?.split('Bearer ')[1];
    if (!idToken) {
      return res.status(401).json({ error: 'No authorization token' });
    }

    const decodedToken = await verifyToken(idToken);
    
    // Check limit first
    const limitCheck = await checkUsageLimit(decodedToken.uid);
    if (!limitCheck.allowed) {
      return res.status(403).json({
        error: 'Usage limit reached',
        message: `You have used all ${FREE_USAGE_LIMIT} free PDF downloads.`,
        usageCount: limitCheck.usageCount,
        limit: FREE_USAGE_LIMIT
      });
    }

    // Get or create user
    const userData = await getOrCreateUser(decodedToken.uid, {
      name: decodedToken.name || '',
      email: decodedToken.email || ''
    });

    // Increment usage
    const updatedUser = await incrementUsageCount(decodedToken.uid);

    res.json({
      success: true,
      usageCount: updatedUser.usageCount || userData.usageCount + 1,
      remainingUses: Math.max(0, FREE_USAGE_LIMIT - (updatedUser.usageCount || userData.usageCount + 1))
    });

  } catch (error) {
    console.error('Download Increment Error:', error.message);
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/download/:filename', (req, res) => {
  const filename = req.params.filename;
  const filePath = path.join(uploadsDir, filename);

  if (!filename.endsWith('.pdf') || filename.includes('..') || filename.includes('/')) {
    return res.status(400).json({ error: 'Invalid filename' });
  }

  if (!fs.existsSync(filePath)) {
    return res.status(404).json({ error: 'File not found or expired' });
  }

  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  
  const fileStream = fs.createReadStream(filePath);
  fileStream.pipe(res);

  fileStream.on('close', () => {
    setTimeout(() => {
      if (fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
        console.log('Cleaned up file:', filename);
      }
    }, 300000); // Delete after 5 minutes
  });
});

// ==================== ERROR HANDLING ====================
app.use((error, req, res, next) => {
  console.error('Express Error:', error.message);
  
  if (error instanceof multer.MulterError) {
    if (error.code === 'LIMIT_FILE_SIZE') {
      return res.status(400).json({
        error: 'File too large',
        message: 'Maximum file size is 10MB'
      });
    }
  }

  res.status(500).json({
    error: 'Server error',
    message: error.message
  });
});

// ==================== START SERVER ====================
app.listen(PORT, () => {
  console.log('='.repeat(60));
  console.log('  PDF SaaS Complete - Server Running');
  console.log('='.repeat(60));
  console.log(`  Port: ${PORT}`);
  console.log(`  Health: http://localhost:${PORT}/api/health`);
  console.log(`  Firebase: ${firebaseInitialized ? 'Connected' : 'Mock Mode'}`);
  console.log('='.repeat(60));
});

module.exports = app;
