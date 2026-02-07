const express = require('express');
const cors = require('cors');
const jwt = require('jsonwebtoken');
const { MongoClient, ServerApiVersion, ObjectId } = require('mongodb');
require('dotenv').config();

const app = express();
const port = process.env.PORT || 5000;

const jwtSecret = process.env.JWT_SECRET ;
const stripeKey = process.env.STRIPE_SECRET_KEY;
const stripe = stripeKey ? require('stripe')(stripeKey) : null;

// Middleware
app.use(cors());
app.use(express.json());

// MongoDB Connection
const uri = process.env.MONGODB_URI;

if (!uri) {
  console.error('❌ MONGODB_URI is not defined!');
  console.error('Please create a .env file with MONGODB_URI or set the environment variable.');
  process.exit(1);
}
const client = new MongoClient(uri, {
  serverApi: {
    version: ServerApiVersion.v1,
    strict: true,
    deprecationErrors: true,
  }
});

let usersCollection;
let tasksCollection;
let submissionsCollection;
let withdrawalsCollection;
let paymentsCollection;
let notificationsCollection;

async function connectDB() {
  try {
    await client.connect();
    const db = client.db('taskfi_db');
    
    usersCollection = db.collection('users');
    tasksCollection = db.collection('tasks');
    submissionsCollection = db.collection('submissions');
    withdrawalsCollection = db.collection('withdrawals');
    paymentsCollection = db.collection('payments');
    notificationsCollection = db.collection('notifications');
    
    console.log('Connected to MongoDB');
  } catch (error) {
    console.error('MongoDB connection error:', error);
  }
}

// JWT Middleware
const verifyToken = (req, res, next) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) {
    return res.status(401).send({ message: 'Unauthorized access' });
  }
  
  jwt.verify(token, jwtSecret, (err, decoded) => {
    if (err) {
      return res.status(403).send({ message: 'Invalid token' });
    }
    req.decoded = decoded;
    next();
  });
};

// Role Verification Middlewares
const verifyBuyer = async (req, res, next) => {
  const email = req.decoded.email;
  const user = await usersCollection.findOne({ email });
  
  if (user?.role !== 'buyer') {
    return res.status(403).send({ message: 'Buyer access required' });
  }
  next();
};

const verifyWorker = async (req, res, next) => {
  const email = req.decoded.email;
  const user = await usersCollection.findOne({ email });
  
  if (user?.role !== 'worker') {
    return res.status(403).send({ message: 'Worker access required' });
  }
  next();
};

const verifyAdmin = async (req, res, next) => {
  const email = req.decoded.email;
  const user = await usersCollection.findOne({ email });
  
  if (user?.role !== 'admin') {
    return res.status(403).send({ message: 'Admin access required' });
  }
  next();
};

// ==================== PHASE 1: AUTH & USERS ====================

// 1. JWT Generation
app.post('/jwt', async (req, res) => {
  const { email } = req.body;
  
  if (!email) {
    return res.status(400).send({ message: 'Email is required' });
  }
  
  const token = jwt.sign({ email }, jwtSecret, { expiresIn: '24h' });
  res.send({ token });
});

// 2. Create/Sync User
app.post('/users', async (req, res) => {
  const { name, email, image, role } = req.body;
  
  if (!email || !name || !role) {
    return res.status(400).send({ message: 'Name, email, and role are required' });
  }
  
  try {
    // Check if user exists
    const existingUser = await usersCollection.findOne({ email });
    
    if (existingUser) {
      return res.send({ message: 'User already exists', user: existingUser });
    }
    
    // Set initial coins based on role
    const initialCoins = role === 'worker' ? 10 : role === 'buyer' ? 50 : 0;
    
    const newUser = {
      name,
      email,
      photo: image || '',
      role,
      coins: initialCoins,
      createdAt: new Date()
    };
    
    const result = await usersCollection.insertOne(newUser);
    res.status(201).send({ ...newUser, _id: result.insertedId });
  } catch (error) {
    console.error('Error creating user:', error);
    res.status(500).send({ message: 'Error creating user', error: error.message });
  }
});

// 3. Get User Profile
app.get('/users/:email', verifyToken, async (req, res) => {
  const email = req.params.email;
  
  // Verify user can only access their own profile (unless admin)
  if (req.decoded.email !== email && req.decoded.role !== 'admin') {
    return res.status(403).send({ message: 'Can only access own profile' });
  }
  
  try {
    const user = await usersCollection.findOne({ email });
    
    if (!user) {
      return res.status(404).send({ message: 'User not found' });
    }
    
    res.send(user);
  } catch (error) {
    res.status(500).send({ message: 'Error fetching user', error: error.message });
  }
});

// ==================== PHASE 2: TASKS ====================

// 4. Create New Task (Buyer)
app.post('/tasks', verifyToken, verifyBuyer, async (req, res) => {
  const { title, detail, required_workers, payable_amount, task_image, completion_date } = req.body;
  const buyerEmail = req.decoded.email;
  
  if (!title || !detail || !required_workers || !payable_amount) {
    return res.status(400).send({ message: 'Title, detail, required_workers, and payable_amount are required' });
  }
  
  try {
    // Calculate total cost
    const totalCost = required_workers * payable_amount;
    
    // Get buyer's current balance
    const buyer = await usersCollection.findOne({ email: buyerEmail });
    
    if (!buyer) {
      return res.status(404).send({ message: 'Buyer not found' });
    }
    
    if (buyer.coins < totalCost) {
      return res.status(400).send({ message: 'Insufficient Funds' });
    }
    
    // Deduct coins from buyer
    await usersCollection.updateOne(
      { email: buyerEmail },
      { $inc: { coins: -totalCost } }
    );
    
    // Create task
    const task = {
      task_title: title,
      task_detail: detail,
      task_image_url: task_image || '',
      required_workers: parseInt(required_workers),
      payable_amount: parseInt(payable_amount),
      completion_date: completion_date || new Date(),
      buyer_email: buyerEmail,
      buyer_name: buyer.name,
      createdAt: new Date(),
      status: 'active'
    };
    
    const result = await tasksCollection.insertOne(task);
    
    res.status(201).send({ 
      message: 'Task created successfully', 
      taskId: result.insertedId,
      deductedCoins: totalCost,
      remainingCoins: buyer.coins - totalCost
    });
  } catch (error) {
    res.status(500).send({ message: 'Error creating task', error: error.message });
  }
});

// 5. Get All Tasks (Worker Public View)
app.get('/tasks', async (req, res) => {
  const filter = req.query.filter;
  
  try {
    let query = {};
    
    // If filter=available, only show tasks with required_workers > 0
    if (filter === 'available') {
      query = { required_workers: { $gt: 0 } };
    }
    
    const tasks = await tasksCollection.find(query).toArray();
    res.send(tasks);
  } catch (error) {
    res.status(500).send({ message: 'Error fetching tasks', error: error.message });
  }
});

// 6. Get My Tasks (Buyer Dashboard)
app.get('/tasks/my-tasks/:email', verifyToken, verifyBuyer, async (req, res) => {
  const email = req.params.email;
  
  // Verify buyer can only access their own tasks
  if (req.decoded.email !== email) {
    return res.status(403).send({ message: 'Can only access own tasks' });
  }
  
  try {
    const tasks = await tasksCollection.find({ buyer_email: email }).toArray();
    res.send(tasks);
  } catch (error) {
    res.status(500).send({ message: 'Error fetching tasks', error: error.message });
  }
});

// 7. Delete Task (Buyer Action)
app.delete('/tasks/:id', verifyToken, verifyBuyer, async (req, res) => {
  const taskId = req.params.id;
  const buyerEmail = req.decoded.email;
  
  try {
    // Find the task
    const task = await tasksCollection.findOne({ 
      _id: new ObjectId(taskId),
      buyer_email: buyerEmail 
    });
    
    if (!task) {
      return res.status(404).send({ message: 'Task not found or unauthorized' });
    }
    
    // Calculate refund (remaining_workers * payable_amount)
    const refund = task.required_workers * task.payable_amount;
    
    // Add refund back to buyer's coins
    await usersCollection.updateOne(
      { email: buyerEmail },
      { $inc: { coins: refund } }
    );
    
    // Delete the task
    await tasksCollection.deleteOne({ _id: new ObjectId(taskId) });
    
    res.send({ 
      message: 'Task deleted successfully', 
      refundAmount: refund 
    });
  } catch (error) {
    res.status(500).send({ message: 'Error deleting task', error: error.message });
  }
});

// ==================== PHASE 3: SUBMISSIONS ====================

// 8. Create Submission (Worker Action)
app.post('/submissions', verifyToken, verifyWorker, async (req, res) => {
  const { task_id, submission_details } = req.body;
  const workerEmail = req.decoded.email;
  
  if (!task_id || !submission_details) {
    return res.status(400).send({ message: 'Task ID and submission details are required' });
  }
  
  try {
    // Get worker info
    const worker = await usersCollection.findOne({ email: workerEmail });
    
    // Get task info
    const task = await tasksCollection.findOne({ _id: new ObjectId(task_id) });
    
    if (!task) {
      return res.status(404).send({ message: 'Task not found' });
    }
    
    // Check if task still has available slots
    if (task.required_workers <= 0) {
      return res.status(400).send({ message: 'No available slots for this task' });
    }
    
    // Check if worker already submitted for this task
    const existingSubmission = await submissionsCollection.findOne({
      task_id: task_id,
      worker_email: workerEmail
    });
    
    if (existingSubmission) {
      return res.status(400).send({ message: 'You have already submitted for this task' });
    }
    
    const submission = {
      task_id: task_id,
      task_title: task.task_title,
      worker_email: workerEmail,
      worker_name: worker.name,
      buyer_email: task.buyer_email,
      submission_details: submission_details,
      payable_amount: task.payable_amount,
      current_date: new Date(),
      status: 'pending'
    };
    
    const result = await submissionsCollection.insertOne(submission);
    
    // Create notification for buyer (optional)
    const notification = {
      message: `${worker.name} submitted work for "${task.task_title}"`,
      toEmail: task.buyer_email,
      actionRoute: '/dashboard/buyer/submissions',
      time: new Date(),
      read: false
    };
    await notificationsCollection.insertOne(notification);
    
    res.status(201).send({ 
      message: 'Submission created successfully', 
      submissionId: result.insertedId 
    });
  } catch (error) {
    res.status(500).send({ message: 'Error creating submission', error: error.message });
  }
});

// 9. Get Submissions for a Buyer (Review)
app.get('/submissions/buyer/:email', verifyToken, verifyBuyer, async (req, res) => {
  const email = req.params.email;
  
  // Verify buyer can only access their own submissions
  if (req.decoded.email !== email) {
    return res.status(403).send({ message: 'Can only access own submissions' });
  }
  
  try {
    const submissions = await submissionsCollection.find({ 
      buyer_email: email,
      status: 'pending'
    }).toArray();
    
    res.send(submissions);
  } catch (error) {
    res.status(500).send({ message: 'Error fetching submissions', error: error.message });
  }
});

// 10. Approve/Reject Submission (Buyer Action)
app.patch('/submissions/:id', verifyToken, verifyBuyer, async (req, res) => {
  const submissionId = req.params.id;
  const { status } = req.body;
  const buyerEmail = req.decoded.email;
  
  if (!status || !['approved', 'rejected'].includes(status)) {
    return res.status(400).send({ message: 'Status must be "approved" or "rejected"' });
  }
  
  try {
    // Find submission
    const submission = await submissionsCollection.findOne({ 
      _id: new ObjectId(submissionId),
      buyer_email: buyerEmail 
    });
    
    if (!submission) {
      return res.status(404).send({ message: 'Submission not found or unauthorized' });
    }
    
    if (submission.status !== 'pending') {
      return res.status(400).send({ message: 'Submission already processed' });
    }
    
    if (status === 'approved') {
      // Add coins to worker
      await usersCollection.updateOne(
        { email: submission.worker_email },
        { $inc: { coins: submission.payable_amount } }
      );
      
      // Decrease required_workers in task
      await tasksCollection.updateOne(
        { _id: new ObjectId(submission.task_id) },
        { $inc: { required_workers: -1 } }
      );
      
      // Update submission status
      await submissionsCollection.updateOne(
        { _id: new ObjectId(submissionId) },
        { $set: { status: 'approved' } }
      );
      
      // Create notification for worker
      const notification = {
        message: `Your submission for "${submission.task_title}" was approved! You earned ${submission.payable_amount} coins.`,
        toEmail: submission.worker_email,
        actionRoute: '/dashboard/worker/submissions',
        time: new Date(),
        read: false
      };
      await notificationsCollection.insertOne(notification);
      
      res.send({ 
        message: 'Submission approved successfully',
        workerPaid: submission.payable_amount
      });
    } else {
      // Rejected - increase required_workers by 1 (slot opens up again)
      await tasksCollection.updateOne(
        { _id: new ObjectId(submission.task_id) },
        { $inc: { required_workers: 1 } }
      );
      
      // Update submission status
      await submissionsCollection.updateOne(
        { _id: new ObjectId(submissionId) },
        { $set: { status: 'rejected' } }
      );
      
      // Create notification for worker
      const notification = {
        message: `Your submission for "${submission.task_title}" was rejected.`,
        toEmail: submission.worker_email,
        actionRoute: '/dashboard/worker/submissions',
        time: new Date(),
        read: false
      };
      await notificationsCollection.insertOne(notification);
      
      res.send({ message: 'Submission rejected successfully' });
    }
  } catch (error) {
    res.status(500).send({ message: 'Error updating submission', error: error.message });
  }
});

// 11. Get My Submissions (Worker History)
app.get('/submissions/worker/:email', verifyToken, verifyWorker, async (req, res) => {
  const email = req.params.email;
  
  // Verify worker can only access their own submissions
  if (req.decoded.email !== email) {
    return res.status(403).send({ message: 'Can only access own submissions' });
  }
  
  try {
    const submissions = await submissionsCollection.find({ worker_email: email }).toArray();
    res.send(submissions);
  } catch (error) {
    res.status(500).send({ message: 'Error fetching submissions', error: error.message });
  }
});

// ==================== PHASE 4: PAYMENTS & WITHDRAWALS ====================

// 12. Create Payment Intent (Stripe)
app.post('/create-payment-intent', async (req, res) => {
  const { price } = req.body;
  
  if (!stripe) {
    return res.status(500).send({ message: 'Stripe is not configured. Add STRIPE_SECRET_KEY to .env' });
  }
  
  if (!price || price <= 0) {
    return res.status(400).send({ message: 'Valid price is required' });
  }
  
  try {
    const paymentIntent = await stripe.paymentIntents.create({
      amount: price * 100, // Stripe expects amount in cents
      currency: 'usd',
      automatic_payment_methods: {
        enabled: true,
      },
    });
    
    res.send({ clientSecret: paymentIntent.client_secret });
  } catch (error) {
    res.status(500).send({ message: 'Error creating payment intent', error: error.message });
  }
});

// 13. Save Payment Info (Post-Payment)
app.post('/payments', verifyToken, async (req, res) => {
  const { email, amount, coins_purchased, transactionId } = req.body;
  
  if (!email || !amount || !coins_purchased || !transactionId) {
    return res.status(400).send({ message: 'Email, amount, coins_purchased, and transactionId are required' });
  }
  
  // Verify user can only save their own payment
  if (req.decoded.email !== email) {
    return res.status(403).send({ message: 'Can only save own payment' });
  }
  
  try {
    // Save payment record
    const payment = {
      buyer_email: email,
      transactionId: transactionId,
      price: amount,
      coins: coins_purchased,
      date: new Date()
    };
    
    await paymentsCollection.insertOne(payment);
    
    // Increase buyer's coin balance
    await usersCollection.updateOne(
      { email: email },
      { $inc: { coins: coins_purchased } }
    );
    
    res.status(201).send({ 
      message: 'Payment saved and coins added successfully',
      coinsAdded: coins_purchased
    });
  } catch (error) {
    res.status(500).send({ message: 'Error saving payment', error: error.message });
  }
});

// 14. Request Withdrawal (Worker)
app.post('/withdrawals', verifyToken, verifyWorker, async (req, res) => {
  const { email, coin_amount, payment_method, account_number, withdrawal_amount } = req.body;
  
  if (!email || !coin_amount || !payment_method || !account_number) {
    return res.status(400).send({ message: 'Email, coin_amount, payment_method, and account_number are required' });
  }
  
  // Verify worker can only request for themselves
  if (req.decoded.email !== email) {
    return res.status(403).send({ message: 'Can only request withdrawal for self' });
  }
  
  try {
    // Get worker info
    const worker = await usersCollection.findOne({ email });
    
    if (!worker) {
      return res.status(404).send({ message: 'Worker not found' });
    }
    
    // Check if worker has enough coins
    if (worker.coins < coin_amount) {
      return res.status(400).send({ message: 'Insufficient coins for withdrawal' });
    }
    
    // Create withdrawal request (coins deducted on approval per requirements)
    const withdrawal = {
      worker_email: email,
      worker_name: worker.name,
      withdrawal_coin: coin_amount,
      withdrawal_amount: withdrawal_amount || (coin_amount / 20), // Default conversion rate
      payment_system: payment_method,
      account_number: account_number,
      withdraw_date: new Date(),
      status: 'pending'
    };
    
    const result = await withdrawalsCollection.insertOne(withdrawal);
    
    res.status(201).send({ 
      message: 'Withdrawal request submitted successfully', 
      withdrawalId: result.insertedId
    });
  } catch (error) {
    res.status(500).send({ message: 'Error creating withdrawal request', error: error.message });
  }
});

// ==================== PHASE 5: ADMINISTRATION ====================

// 15. Get Admin Stats (Home)
app.get('/admin/stats', verifyToken, verifyAdmin, async (req, res) => {
  try {
    // Aggregate counts
    const totalUsers = await usersCollection.countDocuments();
    const totalTasks = await tasksCollection.countDocuments();
    const totalSubmissions = await submissionsCollection.countDocuments();
    const totalWithdrawals = await withdrawalsCollection.countDocuments();
    
    // Calculate total coins in system
    const usersWithCoins = await usersCollection.aggregate([
      { $group: { _id: null, totalCoins: { $sum: '$coins' } } }
    ]).toArray();
    
    const totalCoinsInSystem = usersWithCoins[0]?.totalCoins || 0;
    
    // Count by role
    const workersCount = await usersCollection.countDocuments({ role: 'worker' });
    const buyersCount = await usersCollection.countDocuments({ role: 'buyer' });
    const adminsCount = await usersCollection.countDocuments({ role: 'admin' });
    
    // Pending stats
    const pendingSubmissions = await submissionsCollection.countDocuments({ status: 'pending' });
    const pendingWithdrawals = await withdrawalsCollection.countDocuments({ status: 'pending' });
    
    res.send({
      totalUsers,
      totalTasks,
      totalSubmissions,
      totalWithdrawals,
      totalCoinsInSystem,
      workersCount,
      buyersCount,
      adminsCount,
      pendingSubmissions,
      pendingWithdrawals
    });
  } catch (error) {
    res.status(500).send({ message: 'Error fetching admin stats', error: error.message });
  }
});

// 16. Manage Users (Promote/Ban/Update Role)
app.patch('/users/admin/:id', verifyToken, verifyAdmin, async (req, res) => {
  const userId = req.params.id;
  const { role, action } = req.body;
  
  try {
    if (action === 'delete') {
      const result = await usersCollection.deleteOne({ _id: new ObjectId(userId) });
      
      if (result.deletedCount === 0) {
        return res.status(404).send({ message: 'User not found' });
      }
      
      res.send({ message: 'User deleted successfully' });
    } else if (role) {
      const result = await usersCollection.updateOne(
        { _id: new ObjectId(userId) },
        { $set: { role: role } }
      );
      
      if (result.matchedCount === 0) {
        return res.status(404).send({ message: 'User not found' });
      }
      
      res.send({ message: `User role updated to ${role} successfully` });
    } else {
      res.status(400).send({ message: 'Provide role or action (delete)' });
    }
  } catch (error) {
    res.status(500).send({ message: 'Error updating user', error: error.message });
  }
});

// Get all users (Admin)
app.get('/users', verifyToken, verifyAdmin, async (req, res) => {
  try {
    const users = await usersCollection.find().toArray();
    res.send(users);
  } catch (error) {
    res.status(500).send({ message: 'Error fetching users', error: error.message });
  }
});

// 17. Approve Withdrawal (Admin Action)
app.patch('/withdrawals/:id', verifyToken, verifyAdmin, async (req, res) => {
  const withdrawalId = req.params.id;
  const { status } = req.body;
  
  if (!status || !['approved', 'rejected'].includes(status)) {
    return res.status(400).send({ message: 'Status must be "approved" or "rejected"' });
  }
  
  try {
    // Find withdrawal
    const withdrawal = await withdrawalsCollection.findOne({ _id: new ObjectId(withdrawalId) });
    
    if (!withdrawal) {
      return res.status(404).send({ message: 'Withdrawal not found' });
    }
    
    if (withdrawal.status !== 'pending') {
      return res.status(400).send({ message: 'Withdrawal already processed' });
    }
    
    if (status === 'approved') {
      // Get worker's current balance
      const worker = await usersCollection.findOne({ email: withdrawal.worker_email });
      
      if (!worker) {
        return res.status(404).send({ message: 'Worker not found' });
      }
      
      // Check if worker still has enough coins
      if (worker.coins < withdrawal.withdrawal_coin) {
        return res.status(400).send({ message: 'Worker has insufficient coins' });
      }
      
      // Deduct coins from worker's wallet
      await usersCollection.updateOne(
        { email: withdrawal.worker_email },
        { $inc: { coins: -withdrawal.withdrawal_coin } }
      );
      
      // Update withdrawal status
      await withdrawalsCollection.updateOne(
        { _id: new ObjectId(withdrawalId) },
        { $set: { status: 'approved' } }
      );
      
      // Create notification for worker
      const notification = {
        message: `Your withdrawal request of ${withdrawal.withdrawal_coin} coins ($${withdrawal.withdrawal_amount}) has been approved!`,
        toEmail: withdrawal.worker_email,
        actionRoute: '/dashboard/worker/withdrawals',
        time: new Date(),
        read: false
      };
      await notificationsCollection.insertOne(notification);
      
      res.send({ 
        message: 'Withdrawal approved and coins deducted successfully',
        deductedCoins: withdrawal.withdrawal_coin,
        remainingCoins: worker.coins - withdrawal.withdrawal_coin
      });
    } else {
      // Rejected
      await withdrawalsCollection.updateOne(
        { _id: new ObjectId(withdrawalId) },
        { $set: { status: 'rejected' } }
      );
      
      // Create notification for worker
      const notification = {
        message: `Your withdrawal request of ${withdrawal.withdrawal_coin} coins was rejected.`,
        toEmail: withdrawal.worker_email,
        actionRoute: '/dashboard/worker/withdrawals',
        time: new Date(),
        read: false
      };
      await notificationsCollection.insertOne(notification);
      
      res.send({ message: 'Withdrawal rejected' });
    }
  } catch (error) {
    res.status(500).send({ message: 'Error processing withdrawal', error: error.message });
  }
});

// Get all withdrawals (Admin)
app.get('/withdrawals', verifyToken, verifyAdmin, async (req, res) => {
  try {
    const withdrawals = await withdrawalsCollection.find().toArray();
    res.send(withdrawals);
  } catch (error) {
    res.status(500).send({ message: 'Error fetching withdrawals', error: error.message });
  }
});

// Get worker's withdrawals
app.get('/withdrawals/worker/:email', verifyToken, verifyWorker, async (req, res) => {
  const email = req.params.email;
  
  if (req.decoded.email !== email) {
    return res.status(403).send({ message: 'Can only access own withdrawals' });
  }
  
  try {
    const withdrawals = await withdrawalsCollection.find({ worker_email: email }).toArray();
    res.send(withdrawals);
  } catch (error) {
    res.status(500).send({ message: 'Error fetching withdrawals', error: error.message });
  }
});

// Get notifications for user
app.get('/notifications/:email', verifyToken, async (req, res) => {
  const email = req.params.email;
  
  if (req.decoded.email !== email) {
    return res.status(403).send({ message: 'Can only access own notifications' });
  }
  
  try {
    const notifications = await notificationsCollection
      .find({ toEmail: email })
      .sort({ time: -1 })
      .toArray();
    res.send(notifications);
  } catch (error) {
    res.status(500).send({ message: 'Error fetching notifications', error: error.message });
  }
});

// Mark notification as read
app.patch('/notifications/:id/read', verifyToken, async (req, res) => {
  const notificationId = req.params.id;
  
  try {
    const notification = await notificationsCollection.findOne({ _id: new ObjectId(notificationId) });
    
    if (!notification) {
      return res.status(404).send({ message: 'Notification not found' });
    }
    
    if (notification.toEmail !== req.decoded.email) {
      return res.status(403).send({ message: 'Unauthorized' });
    }
    
    await notificationsCollection.updateOne(
      { _id: new ObjectId(notificationId) },
      { $set: { read: true } }
    );
    
    res.send({ message: 'Notification marked as read' });
  } catch (error) {
    res.status(500).send({ message: 'Error updating notification', error: error.message });
  }
});

// Health check endpoint
app.get('/', (req, res) => {
  res.send('TaskFi Backend API is running!');
});

// Error handling middleware
app.use((err, req, res, next) => {
  console.error(err.stack);
  res.status(500).send({ message: 'Something went wrong!', error: err.message });
});

// Start server
connectDB().then(() => {
  app.listen(port, () => {
    console.log(`TaskFi Server running on port ${port}`);
  });
});
